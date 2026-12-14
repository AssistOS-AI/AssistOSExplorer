// The scan queue survives a core restart: a queued fetch is a row of `scan_queue` until its final outcome, and
// `scans.start()` reloads the rows in order, within the queue limit. The stream client reconnects with its cursor after a
// restart and receives a replay, not a snapshot, so a program whose scan was only queued in memory would never be scanned.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createScratch, evidenceDirectory, scratchDirectory } from '../lib/evidence.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { createRouterFiles } from '../lib/routerFiles.mjs';
import { SCAN_ENTRY, scansFor } from '../lib/scanner/coordinator.mjs';
import { SCANNER_MIGRATIONS } from '../lib/scanner/migrations.mjs';
import { createScannerWorker } from '../lib/scanner/worker.mjs';
import { scannerOps } from '../lib/ops/scanner.mjs';
import { startCore } from '../server/core.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { MARKER_STRING, createSigner, fakeYara, fileEntry, keyOf, sha256Of, startFileServer } from './scannerHelpers.mjs';

const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/testAgent';
const SECRET = 'queue-secret';

// One "run" of the agent on a data directory: core with its database, the coordinator, a Router stand-in, a worker.
// `restart()` stops it and starts another on the same directory, as a crashed or redeployed core would.
async function boot(t, dir, clock, { entries = new Map(), options = {}, knownFor = undefined } = {}) {
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: SELF };
    const socketPath = path.join(dir, 'c.sock');
    const scanOptions = { now: clock.now, env, root: dir, self: SELF, options, ...(knownFor ? { knownFor } : {}) };
    const core = await startCore({ env, now: clock.now, startStream: false, timers: false, migrations: SCANNER_MIGRATIONS, extraOps: scannerOps, socketPath, secret: SECRET, scanOptions });
    const scans = scansFor(core.store, scanOptions);
    const server = await startFileServer(t, { entries });
    const yara = fakeYara();
    const worker = createScannerWorker({
        ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, socketPath, secret: SECRET }),
        routerFiles: createRouterFiles({ env: server.env, signImpl: createSigner().sign, idleMs: 2000 }),
        yara, scratch: createScratch({ dir: scratchDirectory(dir) }), evidenceDir: evidenceDirectory(dir), sleep: async () => {},
    });
    const run = {
        core, scans, server, yara, worker,
        rows: () => core.store.db.prepare('SELECT job_key, requesters FROM scan_queue ORDER BY rowid').all(),
        count: (sql) => Number(core.store.db.prepare(sql).get().n),
        findings: (filter = {}) => core.store.listFindings({ limit: 200, ...filter }),
        drain: async (max = 50) => { let n = 0; while (n < max && await worker.once()) n += 1; return n; },
        stop: () => core.stop(),
    };
    return run;
}

function rigOf(t, dirPromise) {
    const clock = createClock();
    let current = null;
    const api = {
        clock,
        get run() { return current; },
        async start(options = {}) {
            const dir = await dirPromise;
            current = await boot(t, dir, clock, options);
            return current;
        },
        async restart(options = {}) {
            await current.stop();
            return api.start(options);
        },
    };
    t.after(async () => { try { await current?.stop(); } catch { /* stopped */ } });
    return api;
}

const ID = (pid) => ({ pid, start: 900, gen: 1 });

function programOf(pid, sha256, { origin = 'tree', exePath = '/usr/bin/sh', scriptPath = `/tmp/job${pid}.sh`, which = 'script' } = {}) {
    const base = {
        pid, ppid: 1, start: 900, gen: 1, name: 'sh', origin, nested: false, uid: 0,
        owner: { kind: 'agent', agent: AGENT, container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img:1', imageId: 'sha256:aa', canary: false },
        cmd: { text: `sh ${scriptPath}`, rawLength: 12, args: 2, truncated: false }, signals: {},
        exe: { path: exePath, deleted: false, dirWorldWritable: false, location: 'agent-root' },
        script: { status: 'none' },
    };
    if (which === 'script') base.script = { status: 'found', path: scriptPath, location: 'temp', dirWorldWritable: false, fingerprint: { sha256, bytes: 10 } };
    else base.exe = { ...base.exe, fingerprint: { sha256, bytes: 10 } };
    return base;
}
const strictState = (extra = {}) => ({ mode: 'strict', ownerKind: 'agent', origin: 'tree', nested: false, learningUntil: null, known: { exact: () => false, byExe: () => false, byName: () => [] }, ...extra });
const ctxOf = () => ({ mode: 'strict', ownerKind: 'agent', exceptions: new Set(), knownByName: () => [], knownBad: new Set(), r6Enabled: true });
const ask = (run, clock, program, which = 'script', extra = {}) => run.scans.request({ program, which, agent: AGENT, state: strictState(), ctx: ctxOf(), at: clock.now(), ...extra });

function files(n, { marker = false } = {}) {
    return Array.from({ length: n }, (_, index) => fileEntry(`${marker ? `#!/bin/sh\necho ${MARKER_STRING}\n` : ''}queued file number ${index} ${'x'.repeat(30)}`));
}

test('three queued scans survive a core restart on the same database and reach the worker exactly once each', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const set = files(3, { marker: true });
    const entries = () => new Map(set.map((file, index) => [keyOf(ID(10 + index), 'script'), file]));
    const first = await rig.start({ entries: entries() });
    await first.worker.once(); // the scanner has said it is there; nothing is queued yet
    set.forEach((file, index) => assert.equal(ask(first, rig.clock, programOf(10 + index, file.sha256, { scriptPath: `/tmp/q${index}.sh` })).queued, true));
    assert.equal(first.scans.health().queued, 3);
    assert.deepEqual(first.rows().map((row) => row.job_key), set.map((file) => `fetch:${file.sha256}:script`), 'one row per job, in order');
    assert.equal(first.server.requests.length, 0, 'nothing was fetched before the restart');

    const second = await rig.restart({ entries: entries() });
    await second.scans.start();
    assert.equal(second.scans.health().queued, 3, 'all three are back in the queue');
    assert.equal(second.scans.stats.restored, 3);
    assert.equal(await second.drain(), 3);
    const asked = second.server.requests.map((request) => JSON.parse(request.body).sha256);
    assert.deepEqual(asked, set.map((file) => file.sha256), 'each file once, in the order it was queued');
    assert.equal(second.findings({ rule: 'R8' }).length, 3, 'a matching file raises R8 with the restored program');
    assert.equal(second.count('SELECT COUNT(*) AS n FROM scan_queue'), 0, 'finished jobs leave no row');
    assert.equal(second.count('SELECT COUNT(*) AS n FROM scan_results'), 3);

    const third = await rig.restart({ entries: entries() });
    await third.scans.start();
    assert.equal(third.scans.health().queued, 0, 'a completed job is not replayed');
    assert.equal(await third.drain(), 0);
    assert.equal(third.server.requests.length, 0);
});

test('a job that was taken by the scanner and not reported before the restart is queued again; a finished one is not', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const set = files(2);
    const entries = () => new Map(set.map((file, index) => [keyOf(ID(20 + index), 'script'), file]));
    const first = await rig.start({ entries: entries() });
    await first.worker.once();
    set.forEach((file, index) => ask(first, rig.clock, programOf(20 + index, file.sha256)));
    assert.equal(await first.worker.once(), true, 'the first job is done');
    // The second job is leased by the scanner (taken, not reported) when the core stops.
    const leased = first.scans.next({ worker: 'w9', available: true, ruleSetVersion: 'forge-test:aaaa' });
    assert.ok(leased.job);
    assert.equal(first.rows().length, 1, 'the finished job left, the leased one stays');

    const second = await rig.restart({ entries: new Map([[keyOf(ID(21), 'script'), set[1]]]) });
    await second.scans.start();
    assert.equal(second.scans.health().queued, 1);
    assert.equal(await second.drain(), 1);
    assert.deepEqual(second.server.requests.map((request) => JSON.parse(request.body).sha256), [set[1].sha256]);
    assert.equal(second.count('SELECT COUNT(*) AS n FROM scan_queue'), 0);
});

test('every final outcome removes the row: a clean result, a refusal, a vanished program, a dropped job', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const set = files(4);
    const entries = new Map([
        [keyOf(ID(30), 'script'), set[0]],
        [keyOf(ID(31), 'script'), { ...set[1], refusal: { status: 403, code: 'restricted_location' } }],
        [keyOf(ID(32), 'script'), { ...set[2], refusal: { status: 404, code: 'unknown_program' } }],
        [keyOf(ID(33), 'script'), { ...set[3], refusal: { status: 403, code: 'caller_required' } }],
    ]);
    const run = await rig.start({ entries });
    await run.worker.once();
    set.forEach((file, index) => ask(run, rig.clock, programOf(30 + index, file.sha256)));
    assert.equal(run.rows().length, 4);
    for (let i = 0; i < 6; i += 1) { await run.drain(); rig.clock.advance(60_000); }
    assert.equal(run.scans.health().queued, 0);
    assert.equal(run.rows().length, 0, 'no row is left behind by any outcome');
});

test('a program that is gone after the restart gets its outcome through the normal "scan unavailable" path, with the state it had', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const [file] = files(1);
    const first = await rig.start({});
    await first.worker.once();
    ask(first, rig.clock, programOf(40, file.sha256));
    assert.equal(first.rows().length, 1);
    // After the restart the Router knows nothing of the program.
    const second = await rig.restart({ entries: new Map() });
    await second.scans.start();
    assert.equal(await second.drain(), 1);
    const found = second.findings();
    assert.deepEqual(found.map((finding) => [finding.rule, finding.severity, finding.agent]), [[SCAN_ENTRY.unavailable, 'medium', AGENT]]);
    assert.equal(found[0].program.pid, 40);
    assert.equal(second.rows().length, 0);
});

test('a program already on the normal list stays a record after the reload when the core gives the coordinator its view of the list', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const [file] = files(1);
    const first = await rig.start({});
    await first.worker.once();
    ask(first, rig.clock, programOf(50, file.sha256));
    const known = { exact: () => true, byExe: () => true, byName: () => [] };
    const second = await rig.restart({ entries: new Map(), knownFor: (agent) => (agent === AGENT ? known : null) });
    await second.scans.start();
    await second.drain();
    assert.deepEqual(second.findings(), [], 'recorded, no finding');
    assert.equal(second.count('SELECT COUNT(*) AS n FROM scan_entries'), 1);
});

test('the queue limit holds at the reload: rows past it are counted as an overflow and removed, the rest keep their order', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const set = files(5);
    const first = await rig.start({ options: { queueLimit: 10 } });
    await first.worker.once();
    set.forEach((file, index) => ask(first, rig.clock, programOf(60 + index, file.sha256)));
    assert.equal(first.rows().length, 5);
    const entries = new Map(set.map((file, index) => [keyOf(ID(60 + index), 'script'), file]));
    const second = await rig.restart({ entries, options: { queueLimit: 3 } });
    await second.scans.start();
    assert.equal(second.scans.health().queued, 3);
    assert.equal(second.scans.stats.restored, 3);
    assert.equal(second.scans.stats.restoreOverflow, 2, 'reported like an overflow');
    assert.equal(second.scans.stats.queueFull, 2);
    assert.equal(second.rows().length, 3, 'the overflowing rows are gone, so they are not counted at every start');
    await second.drain();
    // Changed with the follow-up of fix batch 1: the two programs whose rows did not fit are asked for again once the queue has
    // room (they are kept in `scan_gap_queue`), after the three that were reloaded and in their own order.
    assert.deepEqual(second.server.requests.map((request) => JSON.parse(request.body).sha256), set.map((file) => file.sha256), 'the first three, in order, then the two that did not fit');
    // A new request meets the limit in the same way while the queue is full.
    assert.equal(second.scans.health().stats.restoreOverflow, 2);
});

test('requests made before start() finished are not duplicated by the reload, and a joined requester is stored', async (t) => {
    const dir = await tempDir(t, 'sm-queue-');
    const rig = rigOf(t, dir);
    const [file] = files(1);
    const first = await rig.start({});
    await first.worker.once();
    ask(first, rig.clock, programOf(70, file.sha256, { scriptPath: '/tmp/a.sh' }));
    ask(first, rig.clock, programOf(71, file.sha256, { scriptPath: '/tmp/b.sh', exePath: '/opt/other' }));
    assert.equal(first.scans.health().queued, 1, 'one job for one file');
    assert.equal(JSON.parse(first.rows()[0].requesters).length, 2, 'both requesters are stored');
    const second = await rig.restart({ entries: new Map([[keyOf(ID(70), 'script'), file]]) });
    // A fresh request for the same file arrives before the reload (the processor replays the batch of a rolled-back transaction).
    ask(second, rig.clock, programOf(70, file.sha256, { scriptPath: '/tmp/a.sh' }));
    await second.scans.start();
    assert.equal(second.scans.health().queued, 1);
    assert.equal(second.count('SELECT COUNT(*) AS n FROM scan_queue'), 1);
    assert.equal(await second.drain(), 1);
    assert.equal(second.server.requests.length, 1, 'one hand-over for the file');
    assert.equal(second.scans.stats.scanned, 1);
});

test('a finding joining a clean lease without keep gets a durable copy job', async (t) => {
    const rig = rigOf(t, tempDir(t, 'sm-lease-copy-'));
    const file = files(1)[0];
    const run = await rig.start({ entries: new Map([[keyOf(ID(302), 'script'), file]]) });
    await run.worker.once();
    ask(run, rig.clock, programOf(301, file.sha256));
    const lease = run.scans.next({ available: true, ruleSetVersion: 'forge-test:aaaa' }).job;
    assert.equal(lease.keep, false);
    const finding = run.core.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'lease', severity: 'high', title: 't', at: rig.clock.now() });
    ask(run, rig.clock, programOf(302, file.sha256), 'script', { findingIds: [Number(finding.id)] });
    await run.scans.report({ jobId: lease.jobId, outcome: 'scanned', rulesVersion: 'forge-test:aaaa', bytes: file.size, matches: [] });
    assert.equal(run.rows().length, 1);
    assert.equal(await run.drain(), 1);
    assert.equal(run.scans.evidence.has(file.sha256), true);
    assert.deepEqual(run.scans.evidence.linkedFindings(file.sha256), [Number(finding.id)]);
});

test('scanner rollback restores an existing lease and discards new queued requests', async (t) => {
    const rig = rigOf(t, tempDir(t, 'sm-scan-rollback-'));
    const [file, other] = files(2);
    const run = await rig.start();
    await run.worker.once();
    ask(run, rig.clock, programOf(401, file.sha256));
    const lease = run.scans.next({ available: true, ruleSetVersion: 'forge-test:aaaa' }).job;
    run.scans.beginTransaction();
    assert.throws(() => run.core.store.transaction(() => {
        ask(run, rig.clock, programOf(402, file.sha256));
        ask(run, rig.clock, programOf(403, other.sha256));
        throw new Error('rollback');
    }), /rollback/);
    run.scans.rollbackTransaction();
    assert.equal(run.scans.health().inFlight, 1);
    assert.equal(run.scans.health().queued, 0);
    assert.equal(JSON.parse(run.rows()[0].requesters).length, 1);
    assert.equal(lease.ids.length, 1);
});

test('lease-time cached overflow with a finding obtains and links a copy', async (t) => {
    const rig = rigOf(t, tempDir(t, 'sm-overflow-copy-'));
    const file = files(1)[0];
    const entries = new Map([[keyOf(ID(501), 'script'), file], [keyOf(ID(502), 'script'), file]]);
    const run = await rig.start({ entries, options: { requestersPerJob: 1 } });
    await run.worker.once();
    ask(run, rig.clock, programOf(501, file.sha256));
    const finding = run.core.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'overflow', severity: 'high', title: 't', at: rig.clock.now() });
    ask(run, rig.clock, programOf(502, file.sha256), 'script', { findingIds: [Number(finding.id)] });
    assert.equal(await run.drain(), 2);
    assert.equal(run.scans.evidence.has(file.sha256), true);
    assert.deepEqual(run.scans.evidence.linkedFindings(file.sha256), [Number(finding.id)]);
    assert.equal(run.rows().length, 0);
});
