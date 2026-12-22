import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { withSessionLock } from '../tools/intake-storage.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, utimes, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createScanIdentity, verifyScanResult } from '../lib/scan-contract.mjs';
import { authorizedV2, requestV2, v2Policy, v2Directory, sealCore, reclaimSubmissions } from '../tools/scan-v2.mjs';

const caller = 'agent:AchillesIDE/roboTeamAgent';
const id = '11111111-1111-1111-1111-111111111111';
const context = { owner: caller, workflow: 'objective', queue: 'objective', kind: 'objective', originalIndexes: [],
    sources: [{ id: 'objective', field: 'objective', role: 'objective' }] };
const lock = async (_root, action) => action();
const fields = { objective: 'A short objective' }, files = [];
process.env.INPUT_GUARD_ANALYSIS_ID = 'a'.repeat(64);

test('v2 describes only configured policy and rejects delegated actors', () => {
    assert.equal(authorizedV2({ sub: caller, actor: { kind: 'agent', id: caller } }), true);
    assert.equal(authorizedV2({ sub: caller, actor: { kind: 'agent', id: caller }, delegation: {} }), false);
    const old = process.env.INPUT_GUARD_ANALYSIS_ID;
    delete process.env.INPUT_GUARD_ANALYSIS_ID;
    assert.throws(v2Policy);
    process.env.INPUT_GUARD_ANALYSIS_ID = old;
});

test('objective jobs pin context and return authenticated core without optional telemetry', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-test-'));
    try {
        const roots = { objectives: root, submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
        const identity = createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
        const request = { action: 'prepare', contractVersion: 2, id, fields, files, identity, context };
        const pending = await requestV2(caller, request, roots, lock);
        assert.equal(verifyScanResult(identity, pending).state, 'pending');
        const directory = v2Directory(root, identity);
        const result = sealCore(identity, { state: 'review', findings: [{ state: 'review', reason: 'classification-uncertain', field: 'objective', excerpt: 'private' }], pendingChecks: [] });
        await writeFile(path.join(directory, 'result.json'), JSON.stringify({ ...result, observations: { arbitrary: true } }));
        const output = await requestV2(caller, { action: 'inspect', contractVersion: 2, id, identity }, roots, lock);
        assert.equal(output.observations, undefined);
        assert.equal(output.findings[0].excerpt, undefined);
        assert.equal(verifyScanResult(identity, output).state, 'review');
        await assert.rejects(requestV2(caller, { ...request, context: { ...context, owner: 'other' } }, roots, lock));
        await assert.rejects(requestV2(caller, { ...request, fields: { objective: 'changed' } }, roots, lock));
        process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
        await assert.rejects(requestV2(caller, { action: 'inspect', contractVersion: 2, id, identity }, roots, lock));
        process.env.INPUT_GUARD_ANALYSIS_ID = 'a'.repeat(64);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('submission scan recomputes identity from staged input', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-test-'));
    try {
        const roots = { objectives: path.join(root, 'obj'), submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
        const subject = 'agent:ScriptaHubAgent/scriptahubAgent';
        const submissionContext = { owner: 'user:1', workflow: 'add-books', queue: 'add-books', kind: 'book-proposal', originalIndexes: [], sources: [{ id: 'field-0', role: 'brief', field: 'description' }] };
        const source = { fields: { description: 'hello' }, files: [] };
        const identity = createScanIdentity({ id, ...submissionContext, ...source, policy: v2Policy() });
        await mkdir(path.join(roots.input, id), { recursive: true });
        await writeFile(path.join(roots.input, id, 'input.json'), JSON.stringify(source));
        const request = { action: 'scan', contractVersion: 2, id, digest: identity.digest, identity, context: submissionContext };
        assert.equal(verifyScanResult(identity, await requestV2(subject, request, roots, lock)).state, 'pending');
        await writeFile(path.join(roots.input, id, 'input.json'), JSON.stringify({ ...source, fields: { description: 'changed' } }));
        await assert.rejects(requestV2(subject, request, roots, lock));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('stable IDs reject changed bytes while an existing job remains', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-test-'));
    try {
        const roots = { objectives: root, submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
        const identity = createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
        await requestV2(caller, { action: 'prepare', contractVersion: 2, id, fields, files, identity, context }, roots, lock);
        const changedFields = { objective: 'other' };
        const changedIdentity = createScanIdentity({ id, ...context, fields: changedFields, files, policy: v2Policy() });
        await assert.rejects(requestV2(caller, { action: 'prepare', contractVersion: 2, id, fields: changedFields, files, identity: changedIdentity, context }, roots, lock));
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('stale generation is retired and stale discard works when policy is disabled', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-test-'));
    try {
        const roots = { objectives: root, submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
        const old = createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
        await requestV2(caller, { action: 'prepare', contractVersion: 2, id, fields, files, identity: old, context }, roots, lock);
        process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
        const current = createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
        const replacement = { action: 'prepare', contractVersion: 2, id, fields, files, identity: current, context };
        const busy = async (dir, action) => dir === v2Directory(root, old) ? null : lock(dir, action);
        await assert.rejects(requestV2(caller, replacement, roots, busy));
        await stat(v2Directory(root, old));
        await assert.rejects(stat(v2Directory(root, current)), { code: 'ENOENT' });
        await requestV2(caller, replacement, roots, lock);
        await assert.rejects(readFile(path.join(v2Directory(root, old), 'job.json')), { code: 'ENOENT' });
        delete process.env.INPUT_GUARD_ANALYSIS_ID;
        const discard = { action: 'discard', contractVersion: 2, id, identity: current };
        assert.deepEqual(await requestV2(caller, discard, roots, async () => null), { ok: false });
        assert.deepEqual(await requestV2(caller, discard, roots, lock), { ok: true });
        assert.deepEqual(await requestV2(caller, discard, roots, lock), { ok: true });
        process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
        assert.equal((await requestV2(caller, replacement, roots, lock)).state, 'pending');
    } finally { process.env.INPUT_GUARD_ANALYSIS_ID = 'a'.repeat(64); await rm(root, { recursive: true, force: true }); }
});

test('pending objective poll refreshes its idle timestamp', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-test-'));
    try {
        const roots = { objectives: root, submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
        const identity = createScanIdentity({ id, ...context, fields, files, policy: v2Policy() });
        await requestV2(caller, { action: 'prepare', contractVersion: 2, id, fields, files, identity, context }, roots, lock);
        const directory = v2Directory(root, identity), old = new Date(Date.now() - 3_600_000);
        await utimes(directory, old, old);
        await requestV2(caller, { action: 'inspect', contractVersion: 2, id, identity }, roots, lock);
        assert.ok((await stat(directory)).mtimeMs > old.getTime() + 1_000);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('cleanup after a policy change needs an authentic terminal result and a withdrawn source', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scan-v2-gc-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const roots = { submissions: path.join(root, 'sub'), input: path.join(root, 'input') };
    const source = { fields: { description: 'A garden' }, files: [] };
    const caller = 'agent:ScriptaHubAgent/scriptahubAgent';
    const context = { owner: 'user:author', workflow: 'add-books', queue: 'add-books', kind: 'book-proposal',
        originalIndexes: [], sources: [{ id: 'field-0', field: 'description', role: 'brief' }] };
    const identity = createScanIdentity({ id, ...context, ...source, policy: v2Policy() });
    const input = path.join(roots.input, id);
    await mkdir(input, { recursive: true });
    await writeFile(path.join(input, 'input.json'), JSON.stringify(source));
    await requestV2(caller, { action: 'scan', id, digest: identity.digest, contractVersion: 2, identity, context }, roots, lock);
    const dir = v2Directory(roots.submissions, identity);
    const result = sealCore(identity, { state: 'passed', findings: [], pendingChecks: [] });
    const file = path.join(dir, 'result.json');
    const retry = path.join(dir, 'retry.json');
    await writeFile(file, JSON.stringify(result));
    await writeFile(retry, JSON.stringify({ attempts: 3, completed: true, nextAt: 0 }));
    const clean = () => reclaimSubmissions(roots.submissions, roots.input, lock);
    await clean();
    await stat(file);
    await rm(input, { recursive: true });
    const prior = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(() => { process.env.INPUT_GUARD_ANALYSIS_ID = prior; });
    process.env.INPUT_GUARD_ANALYSIS_ID = 'c'.repeat(64);
    await rm(file);
    await writeFile(retry, JSON.stringify({ attempts: 2, completed: true, nextAt: 0 }));
    await clean();
    await stat(retry);
    await writeFile(retry, JSON.stringify({ attempts: 3, completed: true, nextAt: 0 }));
    await writeFile(file, JSON.stringify({ ...result, resultDigest: 'a'.repeat(64) }));
    await clean();
    await stat(retry);
    delete process.env.INPUT_GUARD_ANALYSIS_ID;
    await writeFile(file, JSON.stringify(result));
    await clean();
    await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('legacy v2 cancellation verifies original objective ownership and fences delayed prepare', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'legacy-scan-'));
    const pin = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(async () => { process.env.INPUT_GUARD_ANALYSIS_ID = pin; await rm(root, { recursive: true, force: true }); });
    const roots = { objectives: root };
    const locked = process.platform === 'linux' ? withSessionLock : lock;
    const source = { objective: 'O grădină' };
    const identity = createScanIdentity({ id, ...context, fields: source, files, policy: v2Policy() });
    const prepare = { action: 'prepare', contractVersion: 2, id, fields: source, files, identity, context };
    const discard = { action: 'discard', contractVersion: 2, id,
        objectiveSha256: createHash('sha256').update(source.objective).digest('hex') };
    const dir = v2Directory(root, identity);
    await requestV2(caller, prepare, roots, locked);
    await writeFile(path.join(dir, 'retry.json'), JSON.stringify({ attempts: 3, completed: true, nextAt: 0 }));
    delete process.env.INPUT_GUARD_ANALYSIS_ID;
    await assert.rejects(requestV2('agent:ScriptaHubAgent/scriptahubAgent', discard, roots, locked));
    await assert.rejects(requestV2(caller, { ...discard, objectiveSha256: '0'.repeat(64) }, roots, locked));
    await assert.rejects(requestV2(caller, { ...discard, identity }, roots, locked));
    await stat(dir);
    const busy = process.platform === 'linux'
        ? await withSessionLock(dir, () => requestV2(caller, discard, roots, locked))
        : await requestV2(caller, discard, roots, (target, fn) => target === dir ? null : fn());
    assert.equal(busy.ok, false);
    await stat(dir);
    const jobFile = path.join(dir, 'job.json');
    const original = JSON.parse(await readFile(jobFile, 'utf8'));
    await writeFile(jobFile, JSON.stringify({ ...original, context: { ...context, owner: 'other' } }));
    await assert.rejects(requestV2(caller, discard, roots, locked));
    await writeFile(jobFile, JSON.stringify(original));
    // Pre-upgrade migrations could leave an exhausted v1 reservation beside v2.
    const legacy = path.join(root, id);
    await mkdir(legacy);
    const legacyInput = path.join(legacy, 'input.json');
    await writeFile(legacyInput, JSON.stringify({ owner: 'other', fields: source, files: [] }));
    await assert.rejects(requestV2(caller, discard, roots, locked));
    await stat(legacy);
    await stat(dir);
    await writeFile(legacyInput, JSON.stringify({ owner: caller, fields: source, files: [] }));
    await writeFile(path.join(legacy, 'retry.json'), JSON.stringify({ attempts: 3, completed: true, nextAt: 0 }));
    const busyLegacy = process.platform === 'linux'
        ? await withSessionLock(legacy, () => requestV2(caller, discard, roots, locked))
        : await requestV2(caller, discard, roots, (target, fn) => target === legacy ? null : fn());
    assert.equal(busyLegacy.ok, false);
    await stat(legacy);
    assert.deepEqual(await requestV2(caller, discard, roots, locked), { ok: true });
    await assert.rejects(stat(legacy), { code: 'ENOENT' });
    await assert.rejects(stat(dir), { code: 'ENOENT' });
    assert.deepEqual(await requestV2(caller, discard, roots, locked), { ok: true });
    process.env.INPUT_GUARD_ANALYSIS_ID = pin;
    await assert.rejects(requestV2(caller, prepare, roots, locked));
    await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('legacy withdrawal never evicts a live entry to make room', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'withdrawal-limit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const rows = Array.from({ length: 4096 }, (_, index) => ({
        key: index.toString(16).padStart(64, '0'), hash: 'b'.repeat(64), until: Date.now() + 600000,
    }));
    const file = path.join(root, '.withdrawn-objectives.json');
    await writeFile(file, JSON.stringify(rows));
    const input = { action: 'discard', contractVersion: 2, id, objectiveSha256: 'a'.repeat(64) };
    await assert.rejects(requestV2(caller, input, { objectives: root }, lock));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), rows);
    rows[0].until = 1;
    await writeFile(file, JSON.stringify(rows));
    assert.deepEqual(await requestV2(caller, input, { objectives: root }, lock), { ok: true });
    const retained = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(retained.length, rows.length);
    assert.deepEqual(retained.slice(0, -1), rows.slice(1));
});
