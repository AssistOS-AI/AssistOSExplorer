import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { authInfoFromInvocation } from '../../../../shared/invocation-auth.mjs';
import { createRunId } from '../lib/ids.mjs';
import { verifyBoundLeaf, verifyCgroupLeaf, verifyStorageQuotas, WORKLOAD_CEILINGS } from '../lib/limits.mjs';
import { findVerifiedDescendants, parseStatLine, sampleProcess } from '../lib/procfs.mjs';
import { canonicalJson } from '../lib/signing.mjs';
import { openProbeStore } from '../lib/store.mjs';
import { materializeTemplate } from '../lib/templates.mjs';
import { createReaper } from '../server/reaper.mjs';
import { createSupervisor } from '../server/supervisor.mjs';

test('storage free space uses fragment size when provided', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-statfs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const result = verifyStorageQuotas({
        scratchRoots: [root], reserveBytes: 2 * 1024 * 1024,
        statfsSyncImpl: () => ({ bavail: 100, bsize: 2 * 1024 * 1024, frsize: 4096 }),
    });
    assert.equal(result.reasonCode, 'scratch_filesystem_full');
});

test('reaper preserves preexisting second directory and rejects expired release', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-owned-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataScratchRoot = path.join(root, 'data');
    const tmpScratchRoot = path.join(root, 'tmp');
    const leaseDir = path.join(root, 'leases');
    fs.mkdirSync(tmpScratchRoot, { recursive: true });
    const reaper = createReaper({ dataScratchRoot, tmpScratchRoot, leaseDir });
    const conflict = createRunId();
    fs.mkdirSync(path.join(tmpScratchRoot, conflict));
    fs.writeFileSync(path.join(tmpScratchRoot, conflict, 'keep'), 'owned elsewhere');
    await assert.rejects(reaper.spawnRun({ runId: conflict, workerKind: 'resource' }));
    assert.equal(fs.existsSync(path.join(dataScratchRoot, conflict)), false);
    assert.equal(fs.readFileSync(path.join(tmpScratchRoot, conflict, 'keep'), 'utf8'), 'owned elsewhere');
    const expired = createRunId();
    await reaper.spawnRun({ runId: expired, workerKind: 'resource', grantExpiresAt: Date.now() - 1 });
    await assert.rejects(reaper.releaseRun(expired), { code: 'release_expired' });
    assert.equal(reaper.getRunState(expired).released, false);
});

test('lease write failure during finish still stops the owned worker', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-enospc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reaper = createReaper({
        dataScratchRoot: path.join(root, 'data'), tmpScratchRoot: path.join(root, 'tmp'), leaseDir: path.join(root, 'leases'),
        writeLease(file, content) {
            if (JSON.parse(content).state === 'finishing') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
        },
    });
    const runId = createRunId();
    await reaper.spawnRun({ runId, workerKind: 'resource' });
    const result = await reaper.stopRun(runId);
    assert.equal(result.state, 'unresolved');
    assert.equal(result.reason, 'lease_persistence_failed');
    assert.equal(fs.existsSync(path.join(root, 'data', runId)), false);
    assert.equal(fs.existsSync(path.join(root, 'tmp', runId)), false);
});
import { dispatchSecurityProbeTool } from '../tools/security_probe_tool.mjs';

function makeFakeCgroupTree(root, leaf, files) {
    fs.mkdirSync(path.join(root, 'proc', 'self'), { recursive: true });
    fs.writeFileSync(path.join(root, 'proc', 'self', 'cgroup'), `0::${leaf}\n`);
    const leafDir = leaf === '/' ? path.join(root, 'cgroup') : path.join(root, 'cgroup', leaf);
    fs.mkdirSync(leafDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        if (content === null) continue;
        fs.writeFileSync(path.join(leafDir, name), String(content));
    }
    return {
        procRoot: path.join(root, 'proc'),
        cgroupRoot: path.join(root, 'cgroup'),
    };
}

function makeFakeProcProcess(procRoot, pid, { comm, state = 'S', ppid = 1, pgrp = pid, startTime = 1000, utime = 10, stime = 5, rssPages = 100, threads = 1, io = null, ioError = false }) {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    const fieldsAfterComm = [
        state, ppid, pgrp, pgrp, 0, -1, 0, 0, 0, 0, 0,
        utime, stime, 0, 0, 20, 0, threads, 0, startTime, 1024000, rssPages,
        18446744073709551615, 0, 0, 140735000000000,
    ];
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) ${fieldsAfterComm.join(' ')} 0 0 0 0 0\n`);
    fs.writeFileSync(path.join(dir, 'status'), `Name:\t${comm}\nPid:\t${pid}\nThreads:\t${threads}\nUid:\t1000\t1000\t1000\t1000\n`);
    if (io && !ioError) {
        fs.writeFileSync(path.join(dir, 'io'), `rchar: ${io.rchar ?? 0}\nwchar: ${io.wchar ?? 0}\nread_bytes: ${io.readBytes ?? 0}\nwrite_bytes: ${io.writeBytes ?? 0}\n`);
    } else if (ioError) {
        fs.writeFileSync(path.join(dir, 'io'), 'secret', { mode: 0o000 });
    }
}

test('bound cgroup rejects missing binding, wrong leaf and changed finite controls', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-bound-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const leaf = '/ploinky/agents/bound';
    const tree = makeFakeCgroupTree(root, leaf, { 'cgroup.controllers': 'cpu memory pids', 'cpu.max': '200000 100000',
        'memory.max': String(1536 * 1024 * 1024), 'memory.current': '0', 'pids.max': '512', 'pids.current': '1' });
    const args = { ...tree, requestedPreset: 'quick_probe' };
    assert.equal(verifyBoundLeaf({ ...args, env: {} }).ok, false);
    assert.equal(verifyBoundLeaf({ ...args, env: { SECURITY_PROBE_CGROUP_LEAF: '/ploinky/agents/other' } }).ok, false);
    assert.equal(verifyBoundLeaf({ ...args, env: { SECURITY_PROBE_CGROUP_LEAF: leaf } }).ok, true);
    fs.writeFileSync(path.join(tree.cgroupRoot, leaf, 'cpu.max'), '150000 100000');
    assert.equal(verifyBoundLeaf({ ...args, env: { SECURITY_PROBE_CGROUP_LEAF: leaf } }).reasonCode, 'cgroup_limit_mismatch');
});

test('owner refuses failed controls at release and drains on later control loss', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-controls-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let healthy = false;
    let rssBytes = 1024;
    const reaper = createReaper({ dataScratchRoot: path.join(root, 'data'), tmpScratchRoot: path.join(root, 'tmp'), leaseDir: path.join(root, 'leases'),
        sampleIntervalMs: 30, verifyControls: () => ({ ok: healthy }),
        processTelemetry: {
            check: (r) => ({ ok: true, ambiguousLineage: false, aliveIds: r.child.exitCode === null && r.child.signalCode === null ? [{ pid: r.rootPid, startTime: r.rootStartTime }] : [] }),
            sample: (pid, r) => ({ ok: true, startTime: r.rootStartTime, threads: 1, rssBytes, cpuSeconds: 0 }),
        },
    });
    const controls = { cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 10 };
    const first = createRunId();
    await reaper.spawnRun({ runId: first, workerKind: 'resource', durationMs: 5000, controls, grantExpiresAt: Date.now() + 10000 });
    await assert.rejects(reaper.releaseRun(first), { code: 'controls_unavailable' });
    assert.equal(reaper.getRunState(first).released, false);
    healthy = true;
    const second = createRunId();
    await reaper.spawnRun({ runId: second, workerKind: 'resource', durationMs: 5000, controls, grantExpiresAt: Date.now() + 10000, workerConfig: { mode: 'idle', holdMs: 4000 } });
    await reaper.releaseRun(second);
    healthy = false;
    for (let i = 0; i < 80 && !reaper.getRunState(second).finishPromise; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    const result = await reaper.getRunState(second).finishPromise;
    assert.equal(result.reason, 'controls_unavailable');
    healthy = true;
    const third = createRunId();
    await reaper.spawnRun({ runId: third, workerKind: 'resource', durationMs: 5000, controls, grantExpiresAt: Date.now() + 10000, workerConfig: { mode: 'idle', holdMs: 4000 } });
    await reaper.releaseRun(third);
    rssBytes = 129 * 1024 * 1024;
    for (let i = 0; i < 80 && !reaper.getRunState(third).finishPromise; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal((await reaper.getRunState(third).finishPromise).reason, 'workload_limit_exceeded');
});

test('supervisor watchdog accepts healthy runner and drains a stopped runner', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-watchdog-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sup = await createSupervisor({ dataRoot: root,
        env: { ...process.env, SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test', SECURITY_PROBE_DATA_ROOT: root },
        agentServer: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
        watchdogIntervalMs: 200, watchdogTimeoutMs: 300, skipRuntimeCheck: true });
    t.after(async () => { try { sup.children.runnerChild?.kill('SIGCONT'); } catch {} await sup.drain({ reason: 'test_cleanup' }); });
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.equal(sup.admissionOpen, true);
    sup.children.runnerChild.kill('SIGSTOP');
    for (let i = 0; i < 80 && sup.admissionOpen; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sup.admissionOpen, false);
    const outcome = await sup.drain();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.outcome, 'unknown');
});

test('T4.1: verifyCgroupLeaf fails closed on missing controller, unlimited values, ancestor-only, mismatch, headroom, and ceiling breaches', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-cg-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const validFiles = {
        'cgroup.controllers': 'cpu memory pids\n',
        'cpu.max': '200000 100000\n',
        'memory.max': String(1536 * 1024 * 1024),
        'memory.current': String(128 * 1024 * 1024),
        'pids.max': '512',
        'pids.current': '12',
    };

    // Valid leaf
    const okTree = makeFakeCgroupTree(path.join(tmp, 'ok'), '/ploinky/agents/box1', validFiles);
    const okRes = verifyCgroupLeaf({
        ...okTree,
        expectedPlacement: { parent: '/ploinky/agents' },
        expectedLimits: { cpus: 2, memoryMib: 1536, pidsLimit: 512 },
        requestedPreset: 'quick_probe',
    });
    assert.equal(okRes.ok, true);

    // Missing CPU controller
    const noCpu = makeFakeCgroupTree(path.join(tmp, 'nocpu'), '/ploinky/agents/box1', {
        ...validFiles,
        'cgroup.controllers': 'memory pids\n',
    });
    assert.equal(verifyCgroupLeaf({ ...noCpu, requestedPreset: 'quick_probe' }).reasonCode, 'controller_unavailable');

    // Unlimited values ("max")
    for (const [field, code] of [
        ['cpu.max', 'unlimited_cpu_limit'],
        ['memory.max', 'unlimited_memory_limit'],
        ['pids.max', 'unlimited_pids_limit'],
    ]) {
        const unlim = makeFakeCgroupTree(path.join(tmp, `unlim-${field}`), '/ploinky/agents/box1', {
            ...validFiles,
            [field]: field === 'cpu.max' ? 'max 100000\n' : 'max\n',
        });
        assert.equal(verifyCgroupLeaf({ ...unlim, requestedPreset: 'quick_probe' }).reasonCode, code);
    }

    // Ancestor-only placement
    const ancestor = makeFakeCgroupTree(path.join(tmp, 'anc'), '/ploinky/agents', validFiles);
    assert.equal(
        verifyCgroupLeaf({ ...ancestor, expectedPlacement: { parent: '/ploinky/agents' }, requestedPreset: 'quick_probe' }).reasonCode,
        'cgroup_ancestor_only',
    );

    // Wrong placement
    const wrong = makeFakeCgroupTree(path.join(tmp, 'wrong'), '/other/group/box1', validFiles);
    assert.equal(
        verifyCgroupLeaf({ ...wrong, expectedPlacement: { parent: '/ploinky/agents' }, requestedPreset: 'quick_probe' }).reasonCode,
        'cgroup_placement_mismatch',
    );

    // Insufficient PID headroom when counting threads + overhead
    const lowPids = makeFakeCgroupTree(path.join(tmp, 'lowpids'), '/ploinky/agents/box1', {
        ...validFiles,
        'pids.max': '60',
        'pids.current': '45',
    });
    assert.equal(verifyCgroupLeaf({ ...lowPids, requestedPreset: 'quick_probe' }).reasonCode, 'insufficient_pids_headroom');

    // Preset exceeding WORKLOAD_CEILINGS rejected without crashing
    assert.equal(
        verifyCgroupLeaf({
            ...okTree,
            requestedPreset: { cpus: WORKLOAD_CEILINGS.cpus + 1, memoryMib: 128, maxChildPids: 8, durationSeconds: 10 },
        }).reasonCode,
        'preset_exceeds_ceilings',
    );
});

test('T4.2: independent storage quota verification while runner unavailable, WAL/DB cap, 256 KiB summary cap, and retention preserving unresolved rows', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-st-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dataScratch = path.join(tmp, 'data-runs');
    const tmpScratch = path.join(tmp, 'tmp-runs');
    const dbPath = path.join(tmp, 'db', 'probe.sqlite');
    fs.mkdirSync(dataScratch, { recursive: true });
    fs.mkdirSync(tmpScratch, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Independent quota check without opening SQLite
    const q1 = verifyStorageQuotas({
        scratchRoots: [dataScratch, tmpScratch],
        dbPath,
        maxScratchRootBytes: 1024 * 1024,
        maxTotalScratchBytes: 1536 * 1024,
        maxDbBytes: 512 * 1024,
        reserveBytes: 64 * 1024,
    });
    assert.equal(q1.ok, true);

    // Exhaust scratch root 1 independently while runner is down
    fs.writeFileSync(path.join(dataScratch, 'blob.bin'), Buffer.alloc(980 * 1024, 1));
    const q2 = verifyStorageQuotas({
        scratchRoots: [dataScratch, tmpScratch],
        dbPath,
        maxScratchRootBytes: 1024 * 1024,
        maxTotalScratchBytes: 2 * 1024 * 1024,
        maxDbBytes: 512 * 1024,
        reserveBytes: 64 * 1024,
    });
    assert.equal(q2.ok, false);
    assert.equal(q2.reasonCode, 'scratch_quota_exhausted');
    fs.rmSync(path.join(dataScratch, 'blob.bin'));

    // Store retention & 256 KiB summary cap & full WAL/DB quota refusal
    const store = openProbeStore({
        dbPath,
        maxDbBytes: 1024 * 1024,
        reserveBytes: 64 * 1024,
        maxCompletedRuns: 5,
    });
    t.after(() => store.close());

    // Summary > 256 KiB rejected
    assert.throws(
        () => store.allocateRun({
            runId: createRunId(),
            requestId: 'req-huge-summary',
            requestDigest: 'd1',
            scenarioId: 's1',
            presetId: 'quick_probe',
            generation: 1,
            challenge: 'ch',
            artifactDigest: 'ad',
            actorId: 'admin-1',
            preSnapshot: { big: 'x'.repeat(WORKLOAD_CEILINGS.summaryMaxBytes + 100) },
        }),
        (err) => err.code === 'payload_too_large',
    );

    // Insert 8 completed reconciled runs and 1 unresolved run
    const unresolvedId = createRunId();
    store.commitWithAudit(() => {
        for (let i = 0; i < 8; i += 1) {
            const id = createRunId();
            store.db.prepare(`
                INSERT INTO runs (run_id, request_id, request_digest, scenario_id, preset_id, mode, key_class, stage, verdict, cleanup_state, reconciled, generation, challenge, artifact_digest, actor_id, created_at, updated_at)
                VALUES (?, ?, ?, 's1', 'quick_probe', 'live', 'fresh', 'Completed', 'DETECTED', 'cleaned', 1, 1, 'c', 'a', 'admin-1', ?, ?)
            `).run(id, `req-ret-${i}`, `dig-${i}`, 1000 + i, 1000 + i);
        }
        store.db.prepare(`
            INSERT INTO runs (run_id, request_id, request_digest, scenario_id, preset_id, mode, key_class, stage, verdict, cleanup_state, reconciled, generation, challenge, artifact_digest, actor_id, created_at, updated_at)
            VALUES (?, 'req-unresolved', 'dig-u', 's1', 'quick_probe', 'live', 'fresh', 'Error', 'ERROR', 'unresolved', 0, 1, 'c', 'a', 'admin-1', 500, 500)
        `).run(unresolvedId);
    }, { op: 'seed_retention', initiatorId: 'admin-1', outcome: 'ok' });

    const pruned = store.checkpointAndPrune();
    assert.equal(pruned.prunedCount, 3);
    assert.ok(store.getRun(unresolvedId), 'unresolved run must be preserved across pruning');

    // Simulate full WAL exceeding maxDbBytes -> store refuses new work before exhausting space
    fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(980 * 1024, 0xaa));
    assert.throws(
        () => store.allocateRun({
            runId: createRunId(),
            requestId: 'req-wal-full',
            requestDigest: 'd-wal',
            scenarioId: 's1',
            presetId: 'quick_probe',
            generation: 1,
            challenge: 'ch',
            artifactDigest: 'ad',
            actorId: 'admin-1',
        }),
        (err) => err.code === 'db_quota_exhausted',
    );
});

test('T4.3: procfs parsing with spaces/parentheses, lineage tracking after leader exit, and PID/PGID reuse detection', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-proc-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const procRoot = path.join(tmp, 'proc');

    // Parse stat line with spaces and nested parentheses
    const parsed = parseStatLine('4242 (node (worker 1)) S 100 4242 4242 0 -1 0 0 0 0 0 123 45 0 0 20 0 4 0 55555 1024000 512 18446744073709551615 0 0 140735000000000 0 0');
    assert.equal(parsed.pid, 4242);
    assert.equal(parsed.comm, 'node (worker 1)');
    assert.equal(parsed.ppid, 100);
    assert.equal(parsed.pgrp, 4242);
    assert.equal(parsed.utime, 123);
    assert.equal(parsed.stime, 45);
    assert.equal(parsed.startTime, 55555);
    assert.equal(parsed.rssPages, 512);

    // sampleProcess reads stat, Threads:, and io
    makeFakeProcProcess(procRoot, 4242, {
        comm: 'node (worker 1)',
        ppid: 100,
        pgrp: 4242,
        startTime: 55555,
        utime: 200,
        stime: 50,
        rssPages: 100,
        threads: 3,
        io: { readBytes: 4096, writeBytes: 8192 },
    });
    const sample = sampleProcess(4242, { procRoot, clockTicksPerSec: 100, pageSize: 4096 });
    assert.equal(sample.ok, true);
    assert.equal(sample.comm, 'node (worker 1)');
    assert.equal(sample.threads, 3);
    assert.equal(sample.cpuSeconds, 2.5);
    assert.equal(sample.rssBytes, 409600);
    assert.equal(sample.io.writeBytes, 8192);

    // Leader exited (4242 gone), reparented grandchild 4243 verified via knownHandles
    fs.rmSync(path.join(procRoot, '4242'), { recursive: true });
    makeFakeProcProcess(procRoot, 4243, { comm: 'inert-child', ppid: 1, pgrp: 4242, startTime: 55560 });
    const known = new Map([[4243, { pid: 4243, startTime: 55560 }]]);
    const tracked = findVerifiedDescendants(4242, 55555, { procRoot, knownHandles: known });
    assert.equal(tracked.ambiguousLineage, false);
    assert.equal(tracked.verifiedDescendants.length, 1);
    assert.equal(tracked.verifiedDescendants[0].pid, 4243);

    // Stale PID reuse & PGID reuse: 4242 reappears with new startTime and unrelated process shares PGID -> ambiguousLineage: true
    makeFakeProcProcess(procRoot, 4242, { comm: 'unrelated-new', ppid: 1, pgrp: 9999, startTime: 99999 });
    makeFakeProcProcess(procRoot, 7777, { comm: 'stale-pgid-proc', ppid: 1, pgrp: 4242, startTime: 100 });
    const reused = findVerifiedDescendants(4242, 55555, { procRoot, knownHandles: known });
    assert.equal(reused.rootReused, true);
    assert.equal(reused.ambiguousLineage, true);
    assert.equal(reused.verifiedDescendants.some((d) => d.pid === 7777), false);
    assert.equal(reused.verifiedRoot, null);
});

test('T4.4: reaper gate failure points, lost ack, inert grandchild cleanup, lookalike dir preservation, and secret-free worker env', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-reap-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dataScratchRoot = path.join(tmp, 'data-runs');
    const tmpScratchRoot = path.join(tmp, 'tmp-runs');
    const leaseDir = path.join(tmp, 'leases');
    fs.mkdirSync(dataScratchRoot, { recursive: true });
    fs.mkdirSync(tmpScratchRoot, { recursive: true });

    // Place lookalike files/siblings that must NEVER be deleted
    const keepFile1 = path.join(tmpScratchRoot, 'lookalike_keep.txt');
    const keepFile2 = path.join(dataScratchRoot, 'secprobe_keep');
    fs.writeFileSync(keepFile1, 'keep');
    fs.writeFileSync(keepFile2, 'keep');

    const events = [];
    const reaper = createReaper({
        dataScratchRoot,
        tmpScratchRoot,
        leaseDir,
        generation: 1,
        notifyRunnerImpl: (ev) => events.push(ev),
    });

    // 1. Fail before registration: artifact digest mismatch cleans up dirs and refuses spawn
    const badRunId = createRunId();
    await assert.rejects(
        () => reaper.spawnRun({
            runId: badRunId,
            generation: 1,
            workerKind: 'scanner',
            templateId: 'r8_marker_script',
            nonce: '11111111111111111111111111111111',
            expectedArtifactDigest: '0'.repeat(64),
            durationMs: 2000,
        }),
        (err) => err.code === 'artifact_digest_mismatch',
    );
    assert.equal(fs.existsSync(path.join(tmpScratchRoot, badRunId)), false);
    assert.equal(fs.existsSync(path.join(dataScratchRoot, badRunId)), false);

    // 2. Fail after registration & before release (Stop closes fd 3 -> worker exits without running workload)
    const gateRunId = createRunId();
    const mat = materializeTemplate('r2_temp_script', { runId: gateRunId, nonce: '22222222222222222222222222222222' });
    const reg = await reaper.spawnRun({
        runId: gateRunId,
        generation: 1,
        workerKind: 'process',
        templateId: 'r2_temp_script',
        nonce: '22222222222222222222222222222222',
        expectedArtifactDigest: mat.sha256,
        durationMs: 5000,
        workerConfig: { action: 'benign_sleep', holdMs: 200 },
    });
    assert.equal(reg.state, 'active');

    // Lost registration ack retry never spawns twice
    const dupReg = await reaper.spawnRun({
        runId: gateRunId,
        generation: 1,
        workerKind: 'process',
        durationMs: 5000,
    });
    assert.equal(dupReg.deduplicated, true);
    assert.equal(dupReg.pid, reg.pid);

    const aborted = await reaper.abortGate(gateRunId, 'stop_before_release');
    assert.equal(aborted.ok, true);
    assert.equal(aborted.released, false);
    assert.equal(fs.existsSync(path.join(tmpScratchRoot, gateRunId)), false);
    assert.equal(fs.existsSync(path.join(dataScratchRoot, gateRunId)), false);

    // 3. Leader exits early leaving inert grandchild -> reaper cleans grandchild and removes both dirs
    const grandRunId = createRunId();
    await reaper.spawnRun({
        runId: grandRunId,
        generation: 1,
        workerKind: 'process',
        durationMs: 4000,
        workerConfig: { action: 'inert_grandchild', exitLeaderEarly: true, grandchildMs: 5000 },
    });
    await reaper.releaseRun(grandRunId, 1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const stoppedGrand = await reaper.stopRun(grandRunId, 'cleanup_grandchild');
    assert.equal(stoppedGrand.ok, true);
    assert.equal(stoppedGrand.state, 'cleaned');

    // 4. Resource worker + secret-free env check via custom spawn wrapper
    let capturedEnv = null;
    const realChildProcess = await import('node:child_process');
    const envCheckReaper = createReaper({
        dataScratchRoot,
        tmpScratchRoot,
        leaseDir,
        generation: 2,
        spawnImpl: (cmd, args, opts) => {
            capturedEnv = opts.env;
            return realChildProcess.spawn(cmd, args, opts);
        },
    });
    const resRunId = createRunId();
    await envCheckReaper.spawnRun({
        runId: resRunId,
        generation: 2,
        workerKind: 'resource',
        durationMs: 3000,
        workerConfig: { mode: 'file_write', totalBytes: 8192, holdMs: 20 },
    });
    for (const forbidden of Object.keys(capturedEnv)) {
        assert.equal(/SECRET|IPC|SUPERVISOR|TOKEN|KEY/i.test(forbidden), false, `Worker env leaked ${forbidden}`);
    }
    assert.deepEqual(Object.keys(capturedEnv).sort(), [
        'HOME', 'PATH', 'SECPROBE_RUN_ID', 'SECPROBE_WORKER_KIND', 'SECPROBE_WORKLOAD_CONFIG', 'TEMP', 'TMP', 'TMPDIR',
    ]);
    await envCheckReaper.releaseRun(resRunId, 2);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const drained = await envCheckReaper.drainAll('test_done');
    assert.equal(drained.ok, true);

    // Lookalike files intact
    assert.equal(fs.readFileSync(keepFile1, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(keepFile2, 'utf8'), 'keep');
});

test('T4.5: supervisor drain < 4s, hung-runner emergency stop fallback, forced shutdown pending record, and startup reconciliation', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-sup-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataRoot = path.join(tmp, 'data');
    const dataScratchRoot = path.join(dataRoot, 'secprobe', 'runs');
    const tmpScratchRoot = path.join(tmp, 'tmp-runs');
    const leaseDir = path.join(dataRoot, 'secprobe', 'leases');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(dataScratchRoot, { recursive: true });
    fs.mkdirSync(tmpScratchRoot, { recursive: true });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const keyPath = path.join(tmp, 'driver-public.pem');
    fs.writeFileSync(keyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });

    const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4s-'));
    t.after(() => fs.rmSync(sockDir, { recursive: true, force: true }));

    // 1. Supervisor with real reaper + fake sleeper AgentServer (no runner) -> tests hung-runner emergency fallback & < 4s drain
    const sup = await createSupervisor({
        dataRoot,
        env: {
            ...process.env,
            SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
            SECURITY_PROBE_DATA_ROOT: dataRoot,
            SECURITY_PROBE_DATA_SCRATCH_ROOT: dataScratchRoot,
            SECURITY_PROBE_TMP_SCRATCH_ROOT: tmpScratchRoot,
            SECURITY_PROBE_LEASE_DIR: leaseDir,
            SECURITY_PROBE_VERIFY_KEY_PATH: keyPath,
            SECURITY_PROBE_WORKSPACE_ID: 'ws-test',
            SECURITY_PROBE_BOX_ID: 'box-test',
            SECURITY_PROBE_CONTAINER_ID: 'container-test',
            SECURITY_PROBE_ENABLE_GENERATION: '7',
        },
        agentServer: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
        startRunnerProcess: false, // Runner absent/hung!
        startReaperProcess: true,
        startAgentServer: true,
        drainTimeoutMs: 3500,
        skipRuntimeCheck: true,
    });
    t.after(() => sup.drain({ reason: 'test_cleanup' }).catch(() => {}));

    // Spawn a gated run through supervisor
    const runId = createRunId();
    const launched = await sup.launchAndRelease({
        run: { runId },
        grant: { expiresAt: Date.now() + 30000 },
        scenario: { workerKind: 'resource', workerConfig: { mode: 'idle', holdMs: 5000 } },
        preset: { id: 'idle_runtime', durationSeconds: 10 },
    });
    assert.equal(launched.released, true);

    // Tool wrapper falls back to supervisor emergency socket ONLY for security_probe_stop_all when runner is down
    const toolEnv = {
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        SECURITY_PROBE_IPC_SOCKET: sup.runtime.runnerSocket,
        SECURITY_PROBE_IPC_SECRET: sup.runtime.adminSecret,
        SECURITY_PROBE_SUPERVISOR_SOCKET: sup.runtime.supervisorSocket,
        SECURITY_PROBE_SUPERVISOR_SECRET: sup.runtime.supervisorSecret,
    };
    const stopEnvelope = {
        tool: 'security_probe_stop_all',
        input: { reason: 'runner_hung_emergency' },
        metadata: {
            invocation: {
                iss: 'router',
                sub: 'user:admin-1',
                tool: 'security_probe_stop_all',
                actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] },
                user: { id: 'admin-1', roles: ['admin'] },
            },
        },
    };
    const stopRes = await dispatchSecurityProbeTool(
        'security_probe_stop_all',
        stopEnvelope,
        toolEnv,
        { authInfoFromInvocationImpl: authInfoFromInvocation },
    );
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.emergencyFallback, true);
    assert.equal(sup.admissionOpen, false);
    assert.equal(fs.existsSync(path.join(dataRoot, 'secprobe', 'emergency-stops.ndjson')), true);

    // Non-stop_all tool NEVER falls back to supervisor emergency socket
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', {
            tool: 'security_probe_status',
            input: {},
            metadata: {
                invocation: {
                    ...stopEnvelope.metadata.invocation,
                    tool: 'security_probe_status',
                },
            },
        }, toolEnv, { authInfoFromInvocationImpl: authInfoFromInvocation }),
        (err) => err.code === 'runner_unavailable',
    );

    const drainStart = Date.now();
    const drainRes = await sup.drain({ reason: 'test_shutdown' });
    const drainMs = Date.now() - drainStart;
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.outcome, 'cleaned');
    assert.ok(drainMs < 4000, `Drain took ${drainMs} ms >= 4000 ms`);
    assert.equal(fs.existsSync(sup.runtime.directory), false);

    // 2. Startup reconciliation detects emergency-stops.ndjson + nonterminal lease and blocks until reconciled
    fs.mkdirSync(leaseDir, { recursive: true });
    const crashedRunId = createRunId();
    fs.writeFileSync(path.join(leaseDir, `${crashedRunId}.json`), JSON.stringify({
        runId: crashedRunId,
        generation: 1,
        state: 'finishing',
        rootPid: 999999, // Old generation PID must never be signaled!
        dirs: [{ path: path.join(tmpScratchRoot, crashedRunId), dev: 1, ino: 1 }],
    }));

    const { startRunner } = await import('../server/runner.mjs');
    const runner2 = await startRunner({
        env: {
            SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
            SECURITY_PROBE_DATA_ROOT: dataRoot,
            SECURITY_PROBE_VERIFY_KEY_PATH: keyPath,
            SECURITY_PROBE_WORKSPACE_ID: 'ws-test',
            SECURITY_PROBE_BOX_ID: 'box-test',
            SECURITY_PROBE_CONTAINER_ID: 'container-test',
            SECURITY_PROBE_ENABLE_GENERATION: '7',
        },
        socketPath: path.join(sockDir, 'runner2.sock'),
        adminSecret: crypto.randomBytes(16).toString('hex'),
        lifecycleSecret: crypto.randomBytes(16).toString('hex'),
        dataRoot,
        leaseDir,
        bootId: 'boot-test-1',
        catalogImpl: { async listScenarios() { return []; }, async getScenario() { return { id: 'r2_test', mode: 'live', predicate: 'p' }; } },
        verifyRunImpl: async () => ({ verdict: 'INCONCLUSIVE' }),
        skipRuntimeCheck: true,
    });
    t.after(() => runner2.close());
    assert.equal(runner2.reconcileRequired, true);

    const adminActor = authInfoFromInvocation(stopEnvelope.metadata.invocation);
    await assert.rejects(
        () => runner2.dispatch({
            op: 'security_probe_run_start',
            args: { requestId: 'req-while-reconcile', scenarioId: 'r2_test', presetId: 'quick_probe' },
            actor: { ...adminActor, invocation: { ...adminActor.invocation, tool: 'security_probe_run_start' } },
            access: 'admin',
        }),
        (err) => err.code === 'reconcile_required',
    );

    const recPayload = {
        jti: 'jti-rec-sup-1',
        workspaceId: 'ws-test', boxId: 'box-test', containerId: 'container-test', enableGeneration: 7, bootId: 'boot-test-1',
        resolvedLeases: [{ runId: crashedRunId, dirsVerifiedRemoved: true, reason: 'driver_verified' }],
        targetType: 'run_lease', targetId: crashedRunId,
        expiresAt: Date.now() + 60_000,
    };
    const recSig = crypto.sign(null, Buffer.from(canonicalJson(recPayload), 'utf8'), privateKey).toString('base64');
    const recRes = await runner2.dispatch({
        op: 'security_probe_reconcile',
        args: { reconciliation: recPayload, signature: recSig },
        actor: { ...adminActor, invocation: { ...adminActor.invocation, tool: 'security_probe_reconcile' } },
        access: 'admin',
    });
    assert.equal(recRes.cleared, false, 'a lease receipt cannot clear emergency stops');
    assert.equal(recRes.remainingStops, 1);
    const stopAck = { ...recPayload, jti: 'reconcile-exact-stop', targetType: 'emergency_stop',
        targetId: stopRes.stopId, stopIds: [stopRes.stopId], resolvedLeases: [] };
    const stopAckRes = await runner2.dispatch({
        op: 'security_probe_reconcile',
        args: { reconciliation: stopAck, signature: crypto.sign(null, Buffer.from(canonicalJson(stopAck)), privateKey).toString('base64') },
        actor: { ...adminActor, invocation: { ...adminActor.invocation, tool: 'security_probe_reconcile' } },
        access: 'admin',
    });
    assert.equal(stopAckRes.cleared, true);
    assert.equal(runner2.reconcileRequired, false);

    // 3. Forced owner loss records durable pending-shutdown.json and returns unknown outcome
    const supLoss = await createSupervisor({
        dataRoot,
        env: { ...process.env, SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test', SECURITY_PROBE_DATA_ROOT: dataRoot },
        startRunnerProcess: false,
        startReaperProcess: true,
        startAgentServer: false,
        skipRuntimeCheck: true,
    });
    t.after(() => supLoss.drain({ reason: 'test_cleanup' }).catch(() => {}));
    const lossRes = await supLoss.drain({ reason: 'owner_lost', forceFailOwner: true });
    assert.equal(lossRes.ok, false);
    assert.equal(lossRes.outcome, 'unknown');
    assert.equal(fs.existsSync(path.join(dataRoot, 'secprobe', 'pending-shutdown.json')), true);
});

test('T4.6: scannerWorker, resourceWorker (cpu, memory, open_file), and full supervisor+runner+reaper drain order', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-full-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataRoot = path.join(tmp, 'data');
    const dataScratchRoot = path.join(dataRoot, 'secprobe', 'runs');
    const tmpScratchRoot = path.join(tmp, 'tmp-runs');
    const leaseDir = path.join(dataRoot, 'secprobe', 'leases');
    fs.mkdirSync(dataScratchRoot, { recursive: true });
    fs.mkdirSync(tmpScratchRoot, { recursive: true });

    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const keyPath = path.join(tmp, 'driver-public.pem');
    fs.writeFileSync(keyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });

    const reaper = createReaper({ dataScratchRoot, tmpScratchRoot, leaseDir, generation: 1 });
    // Exercise scannerWorker with r8_marker_script
    const scanId = createRunId();
    const mat = materializeTemplate('r8_marker_script', { runId: scanId, nonce: '33333333333333333333333333333333' });
    await reaper.spawnRun({
        runId: scanId,
        generation: 1,
        workerKind: 'scanner',
        templateId: 'r8_marker_script',
        nonce: '33333333333333333333333333333333',
        expectedArtifactDigest: mat.sha256,
        durationMs: 3000,
        workerConfig: { mode: 'marker', holdMs: 20 },
    });
    await reaper.releaseRun(scanId, 1);
    await new Promise((resolve) => setTimeout(resolve, 350));

    // Exercise resourceWorker cpu & memory & open_file
    for (const cfg of [
        { mode: 'cpu', durationMs: 60 },
        { mode: 'memory', memoryBytes: 2 * 1024 * 1024, holdMs: 20 },
        { mode: 'open_file', sizeBytes: 16384, holdMs: 20 },
    ]) {
        const rid = createRunId();
        await reaper.spawnRun({
            runId: rid,
            generation: 1,
            workerKind: 'resource',
            durationMs: 3000,
            workerConfig: cfg,
        });
        await reaper.releaseRun(rid, 1);
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const cpuTargetId = createRunId();
    await reaper.spawnRun({ runId: cpuTargetId, generation: 1, workerKind: 'resource', durationMs: 3000,
        workerConfig: { mode: 'cpu', targetCpuSeconds: 0.02, workMs: 500 } });
    await reaper.releaseRun(cpuTargetId, 1);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(reaper.getRunState(cpuTargetId).telemetry.some((event) => event.event === 'worker_completed' && event.metrics?.targetReached));
    const reaperDrain = await reaper.drainAll('workers_done');
    assert.equal(reaperDrain.ok, true);

    // Full supervisor with real runner + real reaper + sleeper agentServer verifies child exit order
    const sup = await createSupervisor({
        dataRoot,
        env: {
            ...process.env,
            SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
            SECURITY_PROBE_DATA_ROOT: dataRoot,
            SECURITY_PROBE_DATA_SCRATCH_ROOT: dataScratchRoot,
            SECURITY_PROBE_TMP_SCRATCH_ROOT: tmpScratchRoot,
            SECURITY_PROBE_LEASE_DIR: leaseDir,
            SECURITY_PROBE_VERIFY_KEY_PATH: keyPath,
        },
        agentServer: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
        startRunnerProcess: true,
        startReaperProcess: true,
        startAgentServer: true,
        drainTimeoutMs: 3500,
        skipRuntimeCheck: true,
    });
    t.after(() => sup.drain({ reason: 'test_cleanup' }).catch(() => {}));
    const status = await dispatchSecurityProbeTool('security_probe_status', {
        tool: 'security_probe_status',
        input: {},
        metadata: {
            invocation: {
                iss: 'router',
                sub: 'user:admin-1',
                tool: 'security_probe_status',
                actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] },
                user: { id: 'admin-1', roles: ['admin'] },
            },
        },
    }, {
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        SECURITY_PROBE_IPC_SOCKET: sup.runtime.runnerSocket,
        SECURITY_PROBE_IPC_SECRET: sup.runtime.adminSecret,
    }, { authInfoFromInvocationImpl: authInfoFromInvocation });
    assert.equal(status.ok, true);

    const drainRes = await sup.drain({ reason: 'full_order_test' });
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.outcome, 'cleaned');
    const names = drainRes.exitOrder.map((e) => e.name);
    assert.ok(names.indexOf('agentServer') < names.indexOf('reaper'), `Expected agentServer before reaper: ${names}`);
    assert.ok(names.indexOf('reaper') < names.indexOf('runner'), `Expected reaper before runner: ${names}`);
});

test('T4.7: Wave 4 storage quota marker enforcement (M3), reaper dataRoot default (H5), and missing-IPC stop fallback (M1)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t4-w4-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // M3: requireQuotaMarkers enforces .secprobe-quota.json presence
    const scratch1 = path.join(tmp, 'scratch1');
    const scratch2 = path.join(tmp, 'scratch2');
    const dbFile = path.join(tmp, 'db', 'probe.sqlite');
    fs.mkdirSync(scratch1, { recursive: true });
    fs.mkdirSync(scratch2, { recursive: true });
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });

    const missingMarker = verifyStorageQuotas({
        scratchRoots: [scratch1, scratch2],
        dbPath: dbFile,
        requireQuotaMarkers: true,
    });
    assert.equal(missingMarker.ok, false);
    assert.equal(missingMarker.reasonCode, 'scratch_quota_marker_missing');

    fs.writeFileSync(path.join(scratch1, '.secprobe-quota.json'), JSON.stringify({ enforced: true, limitBytes: 64 * 1024 * 1024 }));
    fs.writeFileSync(path.join(scratch2, '.secprobe-quota.json'), JSON.stringify({ enforced: true, limitBytes: 64 * 1024 * 1024 }));
    const withMarkers = verifyStorageQuotas({
        scratchRoots: [scratch1, scratch2],
        dbPath: dbFile,
        requireQuotaMarkers: true,
    });
    assert.equal(withMarkers.ok, true);
    fs.writeFileSync(path.join(scratch1, '.secprobe-quota.json'), JSON.stringify({ limitBytes: 64 * 1024 * 1024 }));
    assert.equal(verifyStorageQuotas({ scratchRoots: [scratch1, scratch2], dbPath: dbFile, requireQuotaMarkers: true }).reasonCode, 'scratch_quota_marker_invalid');
    fs.writeFileSync(path.join(scratch1, '.secprobe-quota.json'), JSON.stringify({ enforced: true, limitBytes: 64 * 1024 * 1024 }));
    const dataRoot = path.join(tmp, 'metadata');
    fs.mkdirSync(dataRoot);
    assert.equal(verifyStorageQuotas({ scratchRoots: [scratch1, scratch2], dbPath: dbFile, dataRoot, requireQuotaMarkers: true }).reasonCode, 'db_quota_marker_missing');
    fs.writeFileSync(path.join(dataRoot, '.secprobe-quota.json'), JSON.stringify({ enforced: true, limitBytes: 65 * 1024 * 1024 }));
    assert.equal(verifyStorageQuotas({ scratchRoots: [scratch1, scratch2], dbPath: dbFile, dataRoot, requireQuotaMarkers: true }).reasonCode, 'db_quota_marker_invalid');
    fs.writeFileSync(path.join(dataRoot, '.secprobe-quota.json'), JSON.stringify({ enforced: true, limitBytes: 64 * 1024 * 1024 }));
    assert.equal(verifyStorageQuotas({ scratchRoots: [scratch1, scratch2], dbPath: dbFile, dataRoot, requireQuotaMarkers: true }).ok, true);

    // H5: createReaper derives dataScratchRoot and leaseDir from SECURITY_PROBE_DATA_ROOT when omitted
    const customDataRoot = path.join(tmp, 'custom-data-root');
    const customTmpScratch = path.join(tmp, 'custom-tmp-scratch');
    fs.mkdirSync(customDataRoot, { recursive: true });
    fs.mkdirSync(customTmpScratch, { recursive: true });
    const envReaper = createReaper({
        env: { ...process.env, SECURITY_PROBE_DATA_ROOT: customDataRoot },
        tmpScratchRoot: customTmpScratch,
        generation: 1,
    });
    const rId = createRunId();
    await envReaper.spawnRun({
        runId: rId,
        generation: 1,
        workerKind: 'resource',
        durationMs: 2000,
        workerConfig: { mode: 'idle', holdMs: 20 },
    });
    assert.equal(fs.existsSync(path.join(customDataRoot, 'secprobe', 'leases', `${rId}.json`)), true);
    assert.equal(fs.existsSync(path.join(customDataRoot, 'secprobe', 'runs', rId)), true);
    const cleaned = await envReaper.stopRun(rId, 'h5_check');
    assert.equal(cleaned.ok, true);

    // M1: security_probe_stop_all falls back to supervisor socket even when runner IPC env vars are absent
    const sup = await createSupervisor({
        dataRoot: customDataRoot,
        env: { ...process.env, SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test', SECURITY_PROBE_DATA_ROOT: customDataRoot },
        startRunnerProcess: false,
        startReaperProcess: true,
        startAgentServer: false,
        skipRuntimeCheck: true,
    });
    t.after(() => sup.drain({ reason: 'test_cleanup' }).catch(() => {}));

    const stopRes = await dispatchSecurityProbeTool(
        'security_probe_stop_all',
        {
            tool: 'security_probe_stop_all',
            input: { reason: 'missing_runner_ipc_env' },
            metadata: {
                invocation: {
                    iss: 'router',
                    sub: 'user:admin-1',
                    tool: 'security_probe_stop_all',
                    actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] },
                    user: { id: 'admin-1', roles: ['admin'] },
                },
            },
        },
        {
            SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
            SECURITY_PROBE_SUPERVISOR_SOCKET: sup.runtime.supervisorSocket,
            SECURITY_PROBE_SUPERVISOR_SECRET: sup.runtime.supervisorSecret,
        },
        { authInfoFromInvocationImpl: authInfoFromInvocation },
    );
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.emergencyFallback, true);
});

test('emergency stop drains reaper despite audit ENOSPC', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stop-full-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sup = await createSupervisor({ dataRoot: root, env: { ...process.env, SECURITY_PROBE_DATA_SCRATCH_ROOT: path.join(root, 'runs'), SECURITY_PROBE_TMP_SCRATCH_ROOT: path.join(root, 'tmp-runs') }, startRunnerProcess: false, startAgentServer: false, skipRuntimeCheck: true,
        appendStop: () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
    t.after(() => sup.drain({ reason: 'test_cleanup' }).catch(() => {}));
    const runId = createRunId();
    const launch = await sup.launchAndRelease({ run: { runId }, grant: { expiresAt: Date.now() + 30000 }, scenario: { workerKind: 'process' }, preset: { durationSeconds: 30 } });
    assert.equal(launch.released, true);
    const result = await sup.handleEmergencyStop({ reason: 'test' });
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.auditRecorded, false);
    assert.equal(result.reaperDrain.ok, true);
    assert.equal(sup.failedStopRecords[0].error, 'ENOSPC');
    assert.equal(sup.admissionOpen, false);
});

test('runner audit failure preserves exact stop identity through supervisor IPC and reconciliation', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stop-ipc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const keyPath = path.join(root, 'key.pem');
    fs.writeFileSync(keyPath, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
    const env = { SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test', SECURITY_PROBE_DATA_ROOT: root, SECURITY_PROBE_VERIFY_KEY_PATH: keyPath, SECURITY_PROBE_WORKSPACE_ID: 'ws', SECURITY_PROBE_BOX_ID: 'box', SECURITY_PROBE_CONTAINER_ID: 'container', SECURITY_PROBE_ENABLE_GENERATION: '7' };
    const sup = await createSupervisor({ env, dataRoot: root, startRunnerProcess: false, startReaperProcess: true, startAgentServer: false, skipRuntimeCheck: true });
    t.after(() => sup.drain({ reason: 'test_cleanup' }).catch(() => {}));
    const { startRunner } = await import('../server/runner.mjs');
    const { ipcEnvironment } = await import('../server/supervisor.mjs');
    const runner = await startRunner({ env: ipcEnvironment(env, sup.runtime, 'runner'), socketPath: sup.runtime.runnerSocket, adminSecret: sup.runtime.adminSecret, lifecycleSecret: sup.runtime.lifecycleSecret, dataRoot: root, bootId: sup.runtime.bootId, skipRuntimeCheck: true });
    t.after(() => runner.close());
    const actorFor = (tool) => authInfoFromInvocation({ tool, actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] }, user: { id: 'admin-1', roles: ['admin'] } });
    const original = runner.store.commitWithAudit;
    runner.store.commitWithAudit = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    const result = await runner.dispatch({ op: 'security_probe_stop_all', args: {}, actor: actorFor('security_probe_stop_all'), access: 'admin' });
    runner.store.commitWithAudit = original;
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.stopId, result.drainResult.stopId);
    const record = JSON.parse(fs.readFileSync(path.join(root, 'secprobe', 'emergency-stops.ndjson'), 'utf8'));
    assert.equal(record.stopId, result.stopId);
    assert.equal(record.actorId, 'admin-1');
    const rec = { jti: 'exact-stop-ipc', workspaceId: 'ws', boxId: 'box', containerId: 'container', enableGeneration: 7, bootId: sup.runtime.bootId, targetType: 'emergency_stop', targetId: result.stopId, stopIds: [result.stopId], expiresAt: Date.now() + 60000 };
    const ack = await runner.dispatch({ op: 'security_probe_reconcile', args: { reconciliation: rec, signature: crypto.sign(null, Buffer.from(canonicalJson(rec)), privateKey).toString('base64') }, actor: actorFor('security_probe_reconcile'), access: 'admin' });
    assert.equal(ack.cleared, true);
});
