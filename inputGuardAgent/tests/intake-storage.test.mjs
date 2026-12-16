import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectIntake, scanObjective } from '../tools/intake.mjs';
import { intakeRoot, removeExpiredSessions, withSessionLock } from '../tools/intake-storage.mjs';
import { scanDispatcher, writeScanResult } from '../tools/scan-queue.mjs';

const linuxOnly = { skip: process.platform !== 'linux' };

test('cleanup removes inactive uploads and leaves fresh and locked sessions alone', linuxOnly, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-cleanup-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const [expired, active, fresh] = Array.from({ length: 3 }, () => path.join(root, randomUUID()));
    const old = new Date(Date.now() - 31 * 60_000);
    for (const directory of [expired, active, fresh]) {
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, 'input.json'), '{}');
        if (directory !== fresh) await fs.utimes(directory, old, old);
    }

    await withSessionLock(active, async () => {
        await removeExpiredSessions(root);
        assert.deepEqual((await fs.readdir(root)).sort(), [active, fresh].map(file => path.basename(file)).sort());
    });
    await removeExpiredSessions(root);
    assert.deepEqual(await fs.readdir(root), [path.basename(fresh)]);
});

test('polling an inspection returns pending without replacing its running scan', linuxOnly, async t => {
    const owner = 'agent:test/guard';
    const { id } = await inspectIntake(owner, { action: 'prepare', fields: { objective: 'Review a manuscript' }, files: [] });
    const directory = path.join(intakeRoot, id);
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await scanObjective(directory, async (source, options) => {
        assert.equal(source, directory);
        const status = await inspectIntake(owner, { action: 'inspect', id });
        assert.equal(status.state, 'pending');
        assert.equal(options?.expectedDigest, status.digest);
        const prepared = await inspectIntake(owner, { action: 'prepare', id, fields: { objective: 'Review a manuscript' } });
        assert.equal(prepared.state, 'pending');
        assert.equal(prepared.digest, status.digest);
        assert.ok(await fs.stat(path.join(directory, 'input.json')));
        return { state: 'passed' };
    });
    const result = await inspectIntake(owner, { action: 'inspect', id });
    assert.equal(result.state, 'passed');
    assert.match(result.digest, /^[0-9a-f]{64}$/);
    await inspectIntake(owner, { action: 'discard', id });
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});

test('the scan queue finishes a second request while the first is still running', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'input-guard-queue-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const slow = path.join(root, 'first');
    const fast = path.join(root, 'second');
    await fs.mkdir(slow);
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const finishedSlow = Promise.withResolvers();
    const calls = [];
    const dispatch = scanDispatcher(root, name => [name], async (directory, name) => {
        calls.push(name);
        if (directory === slow) await release.promise;
        await writeScanResult(directory, { state: 'passed' });
        if (directory === fast) finished.resolve();
        else finishedSlow.resolve();
    });
    try {
        await dispatch();
        await fs.mkdir(fast);
        await dispatch();
        await finished.promise;
        await dispatch();
        await assert.rejects(fs.stat(path.join(slow, 'result.json')), { code: 'ENOENT' });
        assert.deepEqual(calls, ['first', 'second']);
    } finally {
        release.resolve();
        await finishedSlow.promise;
    }
});
