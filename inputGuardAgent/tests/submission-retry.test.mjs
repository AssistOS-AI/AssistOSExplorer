import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { mkdtemp, mkdir, readdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createScanIdentity } from '../lib/scan-contract.mjs';
import { withSessionLock } from '../tools/intake-storage.mjs';
import { runScanAttempt, scanDispatcher, scanStatus } from '../tools/scan-queue.mjs';
import { requestV2, v2Directory, v2Policy, sealCore } from '../tools/scan-v2.mjs';
import * as submissions from '../tools/submission-scans.mjs';

const caller = 'agent:ScriptaHubAgent/scriptahubAgent';
const robo = 'agent:AchillesIDE/roboTeamAgent';
const id = '11111111-1111-1111-1111-111111111111';
const digest = 'a'.repeat(64);
const lock = process.platform === 'linux' ? withSessionLock : async (dir, action) => action(null, await stat(dir));
const busy = async () => null;
const exhausted = { attempts: 3, completed: true, nextAt: 0 };
process.env.INPUT_GUARD_ANALYSIS_ID = 'a'.repeat(64);

const source = { fields: { description: 'A garden' }, files: [] };
const context = { owner: 'user:author', workflow: 'add-books', queue: 'add-books', kind: 'book-proposal',
    originalIndexes: [], sources: [{ id: 'field-0', field: 'description', role: 'brief' }] };

// Both versions store a job as one directory; only the request and the job name differ.
async function job(t, version) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    if (version === 1) {
        const directory = path.join(root, `${id}_${digest}`);
        await mkdir(directory);
        const retry = ({ owner = caller, locked = lock, ...changed } = {}) => {
            const input = { id, digest, ...changed };
            return submissions.retryScan(owner, input.id, input.digest, { root, lock: locked });
        };
        return { directory, digest, retry, passed: { state: 'passed', findings: [], digest } };
    }
    const roots = { objectives: path.join(root, 'objectives'), submissions: path.join(root, 'jobs'), input: path.join(root, 'input') };
    await mkdir(path.join(roots.input, id), { recursive: true });
    await writeFile(path.join(roots.input, id, 'input.json'), JSON.stringify(source));
    const identity = createScanIdentity({ id, ...context, ...source, policy: v2Policy() });
    await requestV2(caller, { action: 'scan', contractVersion: 2, id, digest: identity.digest, identity, context }, roots, lock);
    const retry = ({ owner = caller, locked = lock, ...changed } = {}) =>
        requestV2(owner, { action: 'retry', contractVersion: 2, id, identity, ...changed }, roots, locked);
    return { directory: v2Directory(roots.submissions, identity), digest: identity.digest, identity, retry, roots,
        passed: sealCore(identity, { state: 'passed', findings: [] }) };
}
const save = (directory, name, value) => writeFile(path.join(directory, name), JSON.stringify(value));
const contents = async directory => Object.fromEntries(await Promise.all((await readdir(directory)).sort()
    .map(async name => [name, await readFile(path.join(directory, name), 'utf8')])));

for (const version of [1, 2]) {
    test(`version ${version}: retry gives an exhausted submission a new set of attempts and polling does not`, async t => {
        const { directory, digest, retry } = await job(t, version);
        await save(directory, 'retry.json', { attempts: 2, completed: true, nextAt: 0 });
        let healthy = false, calls = 0;
        const dispatch = scanDispatcher(path.dirname(directory), name => name === path.basename(directory) ? [] : null,
            target => runScanAttempt(target, async () => {
                calls++;
                return healthy ? { state: 'passed', findings: [] } : { state: 'unavailable' };
            }, digest));
        const state = async () => (await scanStatus(directory, digest, Date.now(), lock)).state;
        const settled = async expected => {
            for (let i = 0; i < 500 && await state() !== expected; i++) {
                await dispatch();
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.equal(await state(), expected);
        };
        await settled('unavailable');
        assert.equal(calls, 1);
        healthy = true;
        for (let i = 0; i < 5; i++) { await dispatch(); await new Promise(resolve => setTimeout(resolve, 10)); }
        assert.equal(await state(), 'unavailable');
        assert.equal(calls, 1);
        assert.deepEqual(await retry(), { ok: true });
        assert.equal(await state(), 'pending');
        assert.deepEqual(await retry(), { ok: false }, 'The second request finds a pending job');
        await settled('passed');
        assert.equal(calls, 2);
        assert.deepEqual(await retry(), { ok: false });
    });

    test(`version ${version}: retry clears every exhausted form and leaves the job identity`, async t => {
        const { directory, retry } = await job(t, version);
        const before = await contents(directory);
        for (const files of [
            { 'retry.json': exhausted },
            // An older unavailable result, also the state after an interrupted reset.
            { 'retry.json': exhausted, 'result.json': { state: 'unavailable' } },
            // A worker that stopped during its last attempt no longer holds the lock.
            { 'retry.json': { attempts: 3, completed: false, nextAt: 0 } },
        ]) {
            for (const [name, value] of Object.entries(files)) await save(directory, name, value);
            assert.deepEqual(await retry(), { ok: true });
            assert.deepEqual(await contents(directory), before);
        }
    });

    test(`version ${version}: a reset interrupted between its two deletions can be repeated`, async t => {
        const { directory, digest, retry } = await job(t, version);
        await save(directory, 'result.json', { state: 'unavailable', digest });
        await save(directory, 'retry.json', exhausted);
        let deletions = 0;
        const interrupted = t.mock.method(fs, 'rm', (...args) => ++deletions === 2 ? Promise.reject(Error('Interrupted')) : rm(...args));
        await assert.rejects(retry(), /Interrupted/);
        interrupted.mock.restore();
        assert.equal(deletions, 2);
        assert.equal((await scanStatus(directory, digest, Date.now(), lock)).state, 'unavailable');
        assert.deepEqual(await retry(), { ok: true });
        assert.equal((await scanStatus(directory, digest, Date.now(), lock)).state, 'pending');
    });

    test(`version ${version}: retry changes nothing for a job that is not exhausted`, async t => {
        const { directory, retry, passed } = await job(t, version);
        const later = Date.now() + 600_000;
        for (const files of [
            {},
            { 'retry.json': { attempts: 1, completed: true, nextAt: 0 } },
            { 'retry.json': { attempts: 2, completed: true, nextAt: later } },
            { 'retry.json': { attempts: 3, completed: false, nextAt: later } },
            ...['passed', 'review', 'rejected'].map(state => ({ 'retry.json': exhausted, 'result.json': { ...passed, state } })),
            { 'retry.json': { attempts: 9 } },
        ]) {
            for (const name of ['retry.json', 'result.json']) await rm(path.join(directory, name), { force: true });
            for (const [name, value] of Object.entries(files)) await save(directory, name, value);
            const before = await contents(directory);
            assert.deepEqual(await retry(), { ok: false }, JSON.stringify(files));
            assert.deepEqual(await contents(directory), before);
        }
        await rm(path.join(directory, 'result.json'), { force: true });
        await save(directory, 'retry.json', exhausted);
        assert.deepEqual(await retry({ locked: busy }), { ok: false });
        if (process.platform === 'linux') {
            assert.deepEqual(await withSessionLock(directory, () => retry()), { ok: false });
        }
        assert.deepEqual(JSON.parse(await readFile(path.join(directory, 'retry.json'), 'utf8')), exhausted);
    });

    test(`version ${version}: only ScriptaHub can retry, and a missing job needs no work`, async t => {
        const { directory, retry, identity } = await job(t, version);
        await save(directory, 'retry.json', exhausted);
        const before = await contents(directory);
        const refused = async options => assert.notEqual((await retry(options).catch(() => null))?.ok, true, JSON.stringify(options));
        for (const owner of [robo, 'agent:other/scriptahubAgent', '']) await refused({ owner });
        await refused({ id: '../' + id });
        if (version === 1) await refused({ digest: 'short' });
        else {
            await refused({ digest });
            await refused({ id: '22222222-2222-2222-2222-222222222222' });
            await refused({ identity: { ...identity, analysisId: 'b'.repeat(64) } });
        }
        assert.deepEqual(await contents(directory), before);
        await rm(directory, { recursive: true });
        assert.deepEqual(await retry(), { ok: true });
        await assert.rejects(stat(directory), { code: 'ENOENT' });
    });
}

test('version 2: retry refuses a job stored for another caller or identity', async t => {
    const { directory, identity, retry } = await job(t, 2);
    await save(directory, 'retry.json', exhausted);
    const original = JSON.parse(await readFile(path.join(directory, 'job.json'), 'utf8'));
    for (const changed of [{ caller: robo }, { identity: { ...identity, digest: 'f'.repeat(64) } }]) {
        await save(directory, 'job.json', { ...original, ...changed });
        await assert.rejects(retry());
        assert.deepEqual(JSON.parse(await readFile(path.join(directory, 'retry.json'), 'utf8')), exhausted);
    }
});

test('the tool declares retry and sends version 1 requests to the submission queue', async () => {
    const { tools } = JSON.parse(await readFile(new URL('../mcp-config.json', import.meta.url), 'utf8'));
    assert.ok(tools[0].inputSchema.properties.action.enum.includes('retry'));
    const call = async (sub, input) => {
        const child = spawn(process.execPath, [new URL('../tools/inputGuard.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'inherit'] });
        child.stdin.end(JSON.stringify({ input, metadata: { invocation: { sub, actor: { kind: 'agent', id: sub } } } }));
        let output = '';
        for await (const chunk of child.stdout) output += chunk;
        return JSON.parse(output);
    };
    // The objective path answers a refusal with a findings list; the submission path does not.
    assert.deepEqual(await call(robo, { action: 'retry', id, digest }), { state: 'unavailable' });
    assert.deepEqual(await call(caller, { action: 'retry', id, digest: 'short' }), { state: 'unavailable' });
    assert.equal((await call('agent:other/agent', { action: 'retry', contractVersion: 2, id, identity: {} })).statusCode, 403);
});
