import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { withSessionLock, removeExpiredSessions } from '../tools/intake-storage.mjs';
import { reserveJob } from '../tools/scan-v2.mjs';

const caller = 'agent:ScriptaHubAgent/scriptahubAgent';
const jobName = n => `${n.toString(16).padStart(8, '0')}-1111-1111-1111-111111111111_${'a'.repeat(64)}`;
test('persisted legacy submission reservations enforce per-owner byte limit and release on deletion', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    try {
        for (let i = 0; i < 8; i++) await mkdir(path.join(root, jobName(i)));
        await assert.rejects(reserveJob(root, caller, caller, path.join(root, jobName(9))));
        await reserveJob(root, caller, caller, path.join(root, jobName(0)));
        await rm(path.join(root, jobName(0)), { recursive: true });
        await reserveJob(root, caller, caller, path.join(root, jobName(9)));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('a ninth legacy submission reclaims only finished work with a withdrawn input', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const input = path.join(root, 'input');
    const folder = i => path.join(root, jobName(i));
    const source = i => path.join(input, jobName(i).slice(0, 36));
    await mkdir(input);
    for (let i = 0; i < 8; i++) {
        await mkdir(folder(i));
        await writeFile(path.join(folder(i), 'retry.json'), JSON.stringify({ attempts: 3, completed: true, nextAt: 0 }));
        if (i === 0) continue;
        const result = { digest: 'a'.repeat(64), state: 'passed', findings: [], pendingChecks: [] };
        if (i === 1) result.digest = 'b'.repeat(64);
        if (i === 2) result.state = 'unavailable';
        if (i >= 4) await mkdir(source(i));
        await writeFile(path.join(folder(i), 'result.json'), JSON.stringify(result));
    }
    const admit = lock => reserveJob(root, caller, caller, folder(9), { input, lock });
    await assert.rejects(admit(async () => null));
    const unlocked = async (dir, action) => action(null, await stat(dir));
    // A producer can restore its input while the scanner waits for a job lock.
    await assert.rejects(admit(async (dir, action) => {
        if (dir === folder(3)) await mkdir(source(3));
        return unlocked(dir, action);
    }));
    await rm(source(3), { recursive: true });
    await admit(unlocked);
    await assert.rejects(stat(folder(3)), { code: 'ENOENT' });
    for (const i of [0, 1, 2, 4, 5, 6, 7]) await stat(folder(i));
});
test('v2 objective reservations enforce count per owner across persisted jobs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    const actor = 'agent:AchillesIDE/roboTeamAgent';
    try {
        for (let i = 0; i < 16; i++) {
            const dir = path.join(root, `v2_${jobName(i)}`);
            await mkdir(dir);
            await writeFile(path.join(dir, 'job.json'), JSON.stringify({ context: { owner: actor } }));
        }
        await assert.rejects(reserveJob(root, actor, actor, path.join(root, `v2_${jobName(30)}`)));
        await reserveJob(root, actor, 'other-owner', path.join(root, `v2_${jobName(30)}`));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('idle cleanup retains retry state and removes abandoned jobs without it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    try {
        const retained = path.join(root, '11111111-1111-1111-1111-111111111111');
        const abandoned = path.join(root, '22222222-2222-2222-2222-222222222222');
        await mkdir(retained); await mkdir(abandoned);
        await writeFile(path.join(retained, 'retry.json'), JSON.stringify({ attempts: 3 }));
        const old = new Date(Date.now() - 3_600_000);
        await utimes(retained, old, old); await utimes(abandoned, old, old);
        await removeExpiredSessions(root, Date.now(), async (dir, action) => action(null, await stat(dir)));
        await stat(path.join(retained, 'retry.json'));
        await assert.rejects(stat(abandoned), { code: 'ENOENT' });
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('mixed generations share global and owner quotas, charging corrupt jobs conservatively', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    const actor = 'agent:AchillesIDE/roboTeamAgent';
    try {
        for (let i = 0; i < 64; i++) {
            const id = jobName(i).slice(0, 36);
            const dir = path.join(root, i % 2 ? `v2_${jobName(i)}` : id);
            await mkdir(dir);
            if (i !== 1) await writeFile(path.join(dir, i % 2 ? 'job.json' : 'input.json'), JSON.stringify(i % 2 ? { context: { owner: `owner-${i}` } } : { owner: `owner-${i}` }));
        }
        await assert.rejects(reserveJob(root, actor, 'new-owner', path.join(root, jobName(99).slice(0, 36))));
        await rm(path.join(root, jobName(0).slice(0, 36)), { recursive: true });
        await reserveJob(root, actor, 'new-owner', path.join(root, jobName(99).slice(0, 36)));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('mixed v1 and v2 jobs count toward one owner limit', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-'));
    const actor = 'agent:AchillesIDE/roboTeamAgent';
    try {
        for (let i = 0; i < 16; i++) {
            const dir = path.join(root, i % 2 ? `v2_${jobName(i)}` : jobName(i).slice(0, 36));
            await mkdir(dir);
            await writeFile(path.join(dir, i % 2 ? 'job.json' : 'input.json'), JSON.stringify(i % 2 ? { context: { owner: actor } } : { owner: actor }));
        }
        await assert.rejects(reserveJob(root, actor, actor, path.join(root, jobName(99).slice(0, 36))));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('a live job lock prevents early reclamation and a real ninth reservation succeeds after release', {
    skip: process.platform !== 'linux',
}, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-lock-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const input = path.join(root, 'input');
    await mkdir(input);
    for (let i = 0; i < 8; i++) {
        const job = path.join(root, jobName(i));
        await mkdir(job);
        await writeFile(path.join(job, 'result.json'), JSON.stringify({ state: 'passed', findings: [], digest: 'a'.repeat(64) }));
        if (i) await mkdir(path.join(input, jobName(i).slice(0, 36)));
    }
    const admit = () => reserveJob(root, caller, caller, path.join(root, jobName(9)), { input });
    const first = path.join(root, jobName(0));
    const checked = await withSessionLock(root, async () => {
        const busy = await withSessionLock(first, async () => {
            await assert.rejects(admit(), /Invalid v2 scan request/);
            await stat(first);
            return true;
        });
        assert.equal(busy, true);
        await admit();
        return true;
    });
    assert.equal(checked, true);
    await assert.rejects(stat(first), { code: 'ENOENT' });
});
