// Scratch files and evidence copies: modes, one file per fingerprint, the limit with protected copies, retention, start-up.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
    SCRATCH_NAME, createEvidenceStore, createScratch, evidenceDirectory, scratchDirectory,
} from '../lib/evidence.mjs';
import { MS_DAY } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { SCANNER_MIGRATIONS } from '../lib/scanner/migrations.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { sha256Of } from './scannerHelpers.mjs';

async function world(t, { limitBytes = 1000, fsImpl = fs } = {}) {
    const root = await tempDir(t, 'sm-evidence-');
    const clock = createClock();
    const store = openStore({ path: path.join(root, 'db.sqlite'), now: clock.now, migrations: SCANNER_MIGRATIONS });
    t.after(() => store.close());
    const scratch = createScratch({ dir: scratchDirectory(root) });
    await scratch.ensure();
    const evidence = createEvidenceStore({ db: store.db, transaction: store.transaction, dir: evidenceDirectory(root), scratchDir: scratchDirectory(root), limitBytes, now: clock.now, fsImpl });
    let counter = 0;
    // A scratch file as the worker leaves it: 0600, named scan-<hex>.tmp.
    async function stage(content, { mode = 0o600 } = {}) {
        counter += 1;
        const name = `scan-${String(counter).padStart(32, '0')}.tmp`;
        await fs.writeFile(path.join(scratch.dir, name), content, { mode });
        return { name, bytes: Buffer.byteLength(content), sha256: sha256Of(content) };
    }
    function finding(status = 'open', rule = 'R2', key = String(Math.random())) {
        const saved = store.upsertFinding({ agent: 'a/b', rule, key, severity: 'high', title: 't', at: clock.now() });
        if (status !== 'open') store.setFindingStatus(saved.id, status);
        return Number(saved.id);
    }
    return { root, clock, store, scratch, evidence, stage, finding };
}

const adopt = (w, file, extra = {}) => w.evidence.adopt({ scratchName: file.name, sha256: file.sha256, bytes: file.bytes, which: 'exe', ...extra });
const modeOf = async (file) => (await fs.stat(file)).mode & 0o7777;

test('a kept copy is a 0600 file named by its fingerprint, never executable, and the scratch file is gone', async (t) => {
    const w = await world(t);
    // The scratch file arrives with every right set, as a program from an agent might: the copy never has them.
    const file = await w.stage('#!/bin/sh\necho hi\n', { mode: 0o755 });
    const result = await adopt(w, file, { findingIds: [w.finding()], context: { agent: 'a/b', key: 'k' }, rulesVersion: 'v1' });
    assert.equal(result.state, 'stored');
    const kept = w.evidence.pathOf(file.sha256);
    assert.equal(path.basename(kept), file.sha256);
    assert.equal(await modeOf(kept), 0o600);
    assert.equal((await modeOf(kept)) & 0o111, 0);
    assert.equal(sha256Of(await fs.readFile(kept)), file.sha256);
    await assert.rejects(fs.access(path.join(w.scratch.dir, file.name)));
    assert.equal((await modeOf(evidenceDirectory(w.root))) & 0o077, 0, 'the area itself is owner-only');
    const row = w.evidence.get(file.sha256);
    assert.deepEqual([row.bytes, row.rulesVersion, row.which, row.context], [file.bytes, 'v1', 'exe', { agent: 'a/b', key: 'k' }]);
});

test('one file per fingerprint: the second copy links its findings to the first and removes its scratch file', async (t) => {
    const w = await world(t);
    const a = await w.stage('same bytes');
    const b = await w.stage('same bytes');
    const first = w.finding();
    const second = w.finding();
    assert.equal((await adopt(w, a, { findingIds: [first] })).state, 'stored');
    assert.equal((await adopt(w, b, { findingIds: [second] })).state, 'exists');
    assert.deepEqual(w.evidence.linkedFindings(a.sha256), [first, second]);
    assert.equal(w.evidence.usage().count, 1);
    assert.deepEqual((await fs.readdir(w.scratch.dir)), []);
    assert.deepEqual((await fs.readdir(evidenceDirectory(w.root))), [a.sha256]);
});

test('the limit evicts the oldest unprotected copy first and never one tied to an open finding', async (t) => {
    const w = await world(t, { limitBytes: 300 });
    const stored = [];
    for (const [index, content] of [['old-unprotected', 'x'.repeat(100)], ['protected', 'y'.repeat(100)], ['newer-unprotected', 'z'.repeat(100)]]) {
        const file = await w.stage(content);
        const ids = index === 'protected' ? [w.finding('open')] : [w.finding('dismissed')];
        assert.equal((await adopt(w, file, { findingIds: ids })).state, 'stored');
        stored.push({ index, file });
        w.clock.advance(1000);
    }
    assert.equal(w.evidence.usage().bytes, 300);
    const incoming = await w.stage('n'.repeat(150));
    const result = await adopt(w, incoming, { findingIds: [w.finding()] });
    assert.equal(result.state, 'stored');
    assert.deepEqual(result.evicted, [stored[0].file.sha256, stored[2].file.sha256], 'oldest first, until it fits');
    assert.equal(w.evidence.has(stored[1].file.sha256), true, 'the protected copy stays');
    assert.equal(w.evidence.has(stored[0].file.sha256), false);
    await assert.rejects(fs.access(w.evidence.pathOf(stored[0].file.sha256)), 'the evicted file is gone from disk');
    assert.ok(w.evidence.usage().bytes <= 300);
});

test('A30: when protected copies alone fill the limit, new evidence is not stored, nothing is evicted, and the scratch file is removed', async (t) => {
    const w = await world(t, { limitBytes: 200 });
    const first = await w.stage('a'.repeat(100));
    const second = await w.stage('b'.repeat(100));
    await adopt(w, first, { findingIds: [w.finding('open')] });
    await adopt(w, second, { findingIds: [w.finding('open')] });
    const third = await w.stage('c'.repeat(10));
    const result = await adopt(w, third, { findingIds: [w.finding('open')] });
    assert.equal(result.state, 'storage-full');
    assert.equal(result.reason, 'protected-copies-fill-the-limit');
    assert.deepEqual(result.evicted, []);
    assert.equal(w.evidence.has(first.sha256) && w.evidence.has(second.sha256), true);
    assert.equal(w.evidence.has(third.sha256), false);
    await assert.rejects(fs.access(path.join(w.scratch.dir, third.name)), 'the scratch file of a refusal is removed');
    assert.deepEqual((await fs.readdir(evidenceDirectory(w.root))).sort(), [first.sha256, second.sha256].sort());
    // The administrator deals with a finding: its copy can be evicted, and the new one is kept.
    const [firstFinding] = w.evidence.linkedFindings(first.sha256);
    w.store.setFindingStatus(firstFinding, 'dismissed');
    const retry = await w.stage('c'.repeat(10));
    assert.equal((await adopt(w, retry, { findingIds: [w.finding('open')] })).state, 'stored');
    assert.equal(w.evidence.has(first.sha256), false);
});

test('a file larger than the whole limit is refused even when the area is empty', async (t) => {
    const w = await world(t, { limitBytes: 50 });
    const file = await w.stage('q'.repeat(51));
    const result = await adopt(w, file);
    assert.equal(result.state, 'storage-full');
    assert.equal(result.reason, 'larger-than-the-limit');
});

test('names are checked before any path is built: only scan-<32 hex>.tmp names and 64-hex fingerprints', async (t) => {
    const w = await world(t);
    const file = await w.stage('data');
    for (const bad of ['../etc/passwd', 'scan-1.tmp', '/abs/path', `scan-${'a'.repeat(32)}.tmp/../x`, '']) {
        await assert.rejects(() => w.evidence.adopt({ scratchName: bad, sha256: file.sha256, bytes: file.bytes }), /scratch file name/, bad);
        assert.equal(SCRATCH_NAME.test(bad), false);
    }
    for (const bad of ['../x', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}/`]) {
        await assert.rejects(() => w.evidence.adopt({ scratchName: file.name, sha256: bad, bytes: file.bytes }), /64 lowercase/, bad);
        assert.throws(() => w.evidence.pathOf(bad), /64 lowercase/);
        await assert.rejects(() => w.evidence.remove(bad), /64 lowercase/);
    }
});

test('a scratch file that is a link, has other links or another size is not adopted and is removed', async (t) => {
    const w = await world(t);
    const target = path.join(w.root, 'outside.txt');
    await fs.writeFile(target, 'outside data');
    const linkName = `scan-${'1'.repeat(32)}.tmp`;
    await fs.symlink(target, path.join(w.scratch.dir, linkName));
    const linked = await w.evidence.adopt({ scratchName: linkName, sha256: sha256Of('outside data'), bytes: 12 });
    assert.equal(linked.state, 'invalid');
    assert.equal(await fs.readFile(target, 'utf8'), 'outside data', 'the link target is never touched');
    const hard = await w.stage('hard linked');
    await fs.link(path.join(w.scratch.dir, hard.name), path.join(w.root, 'other-name'));
    assert.equal((await adopt(w, hard)).state, 'invalid');
    const wrong = await w.stage('size differs');
    assert.equal((await w.evidence.adopt({ scratchName: wrong.name, sha256: wrong.sha256, bytes: wrong.bytes + 1 })).state, 'invalid');
    assert.equal((await w.evidence.adopt({ scratchName: `scan-${'9'.repeat(32)}.tmp`, sha256: wrong.sha256, bytes: 1 })).reason, 'missing');
    assert.equal(w.evidence.usage().count, 0);
});

test('90 days: expired copies are deleted whatever their findings say, and the finding hears about it', async (t) => {
    const w = await world(t, { limitBytes: 10_000 });
    const old = await w.stage('old copy');
    const fresh = await w.stage('fresh copy');
    const oldFinding = w.finding('open');
    await adopt(w, old, { findingIds: [oldFinding] });
    w.clock.advance(60 * MS_DAY);
    await adopt(w, fresh, { findingIds: [w.finding()] });
    w.clock.advance(31 * MS_DAY);
    const seen = [];
    const expired = await w.evidence.purgeExpired(90, w.clock.now(), (sha, linked) => seen.push([sha, linked]));
    assert.deepEqual(expired, [old.sha256]);
    assert.deepEqual(seen, [[old.sha256, [oldFinding]]]);
    assert.equal(w.evidence.has(old.sha256), false);
    await assert.rejects(fs.access(w.evidence.pathOf(old.sha256)));
    assert.equal(w.evidence.has(fresh.sha256), true);
    assert.deepEqual(w.evidence.linkedFindings(old.sha256), []);
});

test('start-up: a row without a file is dropped and a file without a row is deleted; foreign names are left alone', async (t) => {
    const w = await world(t);
    const withBoth = await w.stage('both');
    const rowOnly = await w.stage('row only');
    await adopt(w, withBoth);
    await adopt(w, rowOnly);
    await fs.rm(w.evidence.pathOf(rowOnly.sha256));
    const orphan = sha256Of('orphan');
    await fs.writeFile(path.join(evidenceDirectory(w.root), orphan), 'orphan');
    await fs.writeFile(path.join(evidenceDirectory(w.root), 'README'), 'not ours');
    const result = await w.evidence.reconcile();
    assert.deepEqual(result, { missing: 1, orphans: 1 });
    assert.equal(w.evidence.has(rowOnly.sha256), false);
    assert.deepEqual((await fs.readdir(evidenceDirectory(w.root))).sort(), ['README', withBoth.sha256].sort());
});

test('rules versions: staleFor lists the copies scanned with another rule set (or none)', async (t) => {
    const w = await world(t);
    const a = await w.stage('a');
    const b = await w.stage('b');
    await adopt(w, a, { rulesVersion: 'v1' });
    await adopt(w, b, { rulesVersion: null });
    assert.deepEqual(w.evidence.staleFor('v1').map((row) => row.sha256), [b.sha256]);
    assert.equal(w.evidence.staleFor('v2').length, 2);
    w.evidence.setRulesVersion(b.sha256, 'v2');
    w.evidence.setRulesVersion(a.sha256, 'v2');
    assert.equal(w.evidence.staleFor('v2').length, 0);
});

test('the scratch area is bounded, named safely, and emptied at start', async (t) => {
    const root = await tempDir(t, 'sm-scratch-');
    const scratch = createScratch({ dir: path.join(root, 'scratch'), limitBytes: 1000, random: () => 'f'.repeat(32) });
    const first = await scratch.allocate(600);
    assert.equal(first.name, `scan-${'f'.repeat(32)}.tmp`);
    assert.equal(SCRATCH_NAME.test(first.name), true);
    await fs.writeFile(first.path, Buffer.alloc(600, 1));
    await assert.rejects(() => scratch.allocate(500), (error) => error.code === 'scratch_full');
    assert.equal((await scratch.allocate(400)).name, first.name);
    assert.deepEqual(await scratch.usage(), { bytes: 600, files: 1 });
    await fs.writeFile(path.join(scratch.dir, 'stale'), 'left over');
    assert.equal(await scratch.purge(), 2);
    assert.deepEqual(await fs.readdir(scratch.dir), []);
    assert.equal((await modeOf(scratch.dir)) & 0o077, 0);
    assert.throws(() => scratch.pathOf('../x'), /scratch file name/);
    assert.equal(await scratch.remove('../x'), false);
});


test('filesystem removal errors preserve the evidence row, links and bytes for retry', async (t) => {
    let fail = true;
    const fsImpl = { ...fs, rm: async (target, options) => {
        if (fail && /^[a-f0-9]{64}$/.test(path.basename(target))) throw Object.assign(new Error('disk error'), { code: 'EIO' });
        return fs.rm(target, options);
    } };
    const w = await world(t, { fsImpl });
    const file = await w.stage('retryable evidence');
    const id = w.finding();
    await adopt(w, file, { findingIds: [id] });
    await assert.rejects(w.evidence.remove(file.sha256), { code: 'EIO' });
    assert.equal(w.evidence.usage().bytes, file.bytes);
    assert.deepEqual(w.evidence.linkedFindings(file.sha256), [id]);
    assert.equal(await fs.readFile(w.evidence.pathOf(file.sha256), 'utf8'), 'retryable evidence');
    fail = false;
    assert.equal(await w.evidence.remove(file.sha256), true);
    assert.equal(w.evidence.usage().bytes, 0);
});

test('a removal reserves its copy until unlink completes and a concurrent adoption waits', async (t) => {
    let release;
    let started;
    const entered = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let block = false;
    const fsImpl = { ...fs, rm: async (target, options) => {
        if (block && /^[a-f0-9]{64}$/.test(path.basename(target))) { started(); await gate; }
        return fs.rm(target, options);
    } };
    const w = await world(t, { fsImpl });
    const file = await w.stage('concurrent copy');
    const replacement = await w.stage('concurrent copy');
    const id = w.finding();
    await adopt(w, file);
    block = true;
    const removing = w.evidence.remove(file.sha256);
    await entered;
    assert.equal(w.evidence.has(file.sha256), false);
    assert.equal(w.evidence.link(file.sha256, [id]), 0);
    const adopting = adopt(w, replacement, { findingIds: [id] });
    release();
    await removing;
    assert.equal((await adopting).state, 'stored');
    assert.deepEqual(w.evidence.linkedFindings(file.sha256), [id]);
    assert.equal(await fs.readFile(w.evidence.pathOf(file.sha256), 'utf8'), 'concurrent copy');
});
