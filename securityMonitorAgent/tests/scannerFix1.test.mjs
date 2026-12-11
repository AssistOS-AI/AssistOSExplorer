// Review fix batch 1, SCANNER slice (S1, S2, S3, S4, A2, R-short). Every test here fails on the frozen candidate `3fae0cd5`
// and passes on the fix, except the ones that say they are controls (they pin behaviour that the fix keeps). The reviewer's
// reproductions are the first tests of S1 to S4. Same rig as scannerFlow.test.mjs: the
// real core, store, IPC socket, coordinator, worker and Router client, a local Router stand-in and a stand-in for `yr`.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import { createScratch, evidenceDirectory, scratchDirectory } from '../lib/evidence.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { createRouterFiles } from '../lib/routerFiles.mjs';
import { MS_DAY, MS_MINUTE } from '../lib/settings.mjs';
import { SCAN_ENTRY, createScanCoordinator, scansFor } from '../lib/scanner/coordinator.mjs';
import { SCANNER_MIGRATIONS } from '../lib/scanner/migrations.mjs';
import { createScannerWorker } from '../lib/scanner/worker.mjs';
import { scannerOps } from '../lib/ops/scanner.mjs';
import { startCore } from '../server/core.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { MARKER_STRING, PLOINKY_ROOT, createSigner, fakeYara, fileEntry, keyOf, sha256Of, startFileServer } from './scannerHelpers.mjs';
import { OUTCOMES, kindOf } from '../lib/routerFiles.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_evidence_delete', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/testAgent';
const SECRET = 'fix1-secret';
const HELLO = { worker: 'w1', available: true, ruleSetVersion: 'forge-test:aaaa', yaraVersion: 'x' };

async function rig(t, { entries = new Map(), options = {}, yaraOptions = {}, evidenceLimitBytes = 1 << 20, evidenceFs = undefined } = {}) {
    const dir = await tempDir(t, 'sm-fix1-');
    const clock = createClock();
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: SELF };
    const socketPath = path.join(dir, 'c.sock');
    const scanOptions = { now: clock.now, env, root: dir, self: SELF, evidenceLimitBytes, evidenceFs, options };
    const core = await startCore({ env, now: clock.now, startStream: false, timers: false, migrations: SCANNER_MIGRATIONS, extraOps: scannerOps, socketPath, secret: SECRET, scanOptions });
    t.after(() => core.stop());
    const scans = scansFor(core.store, scanOptions);
    const server = await startFileServer(t, { entries });
    const yara = fakeYara(yaraOptions);
    const worker = createScannerWorker({
        ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, socketPath, secret: SECRET }),
        routerFiles: createRouterFiles({ env: server.env, signImpl: createSigner().sign, idleMs: 2000 }),
        yara, scratch: createScratch({ dir: scratchDirectory(dir) }), evidenceDir: evidenceDirectory(dir), sleep: async () => {}, workerId: 'w1',
    });
    const drain = async (max = 50) => { let n = 0; while (n < max && await worker.once()) n += 1; return n; };
    return {
        dir, env, clock, core, scans, server, yara, worker, drain, store: core.store,
        findings: (filter = {}) => core.store.listFindings({ limit: 500, ...filter }),
        rows: (sql, ...args) => core.store.db.prepare(sql).all(...args),
    };
}

const ID = (pid) => ({ pid, start: 900, gen: 1 });

function prog(pid, sha256, bytes, scriptPath, location = 'temp') {
    return {
        pid, ppid: 1, start: 900, gen: 1, name: 'node', origin: 'tree', nested: false, uid: 0,
        owner: { kind: 'agent', agent: AGENT, container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img:1', imageId: 'sha256:aa', canary: false },
        cmd: { text: `node ${scriptPath}`, rawLength: 12, args: 2, truncated: false }, signals: {},
        exe: { path: '/usr/bin/node', deleted: false, dirWorldWritable: false, location: 'agent-root' },
        script: { status: 'found', path: scriptPath, location, dirWorldWritable: false, fingerprint: { sha256, bytes } },
    };
}
const state = (mode) => ({ mode, ownerKind: 'agent', origin: 'tree', nested: false, learningUntil: null, known: { exact: () => false, byExe: () => false, byName: () => [] } });
const ctx = (mode) => ({ mode, ownerKind: 'agent', exceptions: new Set(), knownByName: () => [], knownBad: new Set(), r6Enabled: true });
const ask = (w, program, mode = 'strict', extra = {}) => w.scans.request({ program, which: 'script', agent: AGENT, state: state(mode), ctx: ctx(mode), at: w.clock.now(), ...extra });
const marker = (extra = '') => fileEntry(`console.log("${MARKER_STRING}") // ${extra}\n`);
const entryRows = (w, kind = SCAN_ENTRY.unavailable) => w.rows('SELECT kind, detail, count FROM scan_entries WHERE kind = ?', kind);
const entryCount = (w, kind = SCAN_ENTRY.unavailable) => entryRows(w, kind).reduce((sum, row) => sum + Number(row.count), 0);

// ----- S1: a failure of one program never short-circuits another program's request -----

for (const mode of ['strict', 'relaxed']) {
    test(`S1 (${mode}): a decoy refused in the private home, then the same bytes in /tmp: the eligible program is scanned and raises R8`, async (t) => {
        const file = marker('s1a');
        const entries = new Map([
            [keyOf(ID(1), 'script'), { ...file, refusal: { status: 403, code: 'restricted_location' } }],
            [keyOf(ID(2), 'script'), file],
        ]);
        const w = await rig(t, { entries });
        await w.worker.once();
        ask(w, prog(1, file.sha256, file.size, '/root/m.js', 'private-home'), mode);
        await w.drain();
        w.clock.advance(10_000);
        const second = ask(w, prog(2, file.sha256, file.size, '/tmp/m.js', 'temp'), mode);
        assert.equal(second.queued, true, JSON.stringify(second));
        await w.drain();
        const r8 = w.findings({ rule: 'R8' });
        assert.equal(r8.length, 1, 'the eligible marker script is scanned');
        assert.equal(r8[0].program.pid, 2);
        assert.equal(r8[0].severity, 'high');
        // The decoy is not forgotten: its own request ended in the private-location entry.
        const decoy = mode === 'strict' ? w.findings({ rule: SCAN_ENTRY.privateLocation }).length : entryCount(w, SCAN_ENTRY.privateLocation);
        assert.equal(decoy, 1);
    });
}

test('S1: a program that quick-exited (version_changed) does not keep the same bytes from being scanned when another program runs them 30 s later', async (t) => {
    const file = marker('s1b');
    const entries = new Map([[keyOf(ID(21), 'script'), { ...file, refusal: { status: 409, code: 'version_changed' } }], [keyOf(ID(22), 'script'), file]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    ask(w, prog(21, file.sha256, file.size, '/tmp/a.js'), 'relaxed');
    await w.drain();
    w.clock.advance(30_000);
    const second = ask(w, prog(22, file.sha256, file.size, '/tmp/b.js'), 'relaxed');
    assert.equal(second.queued, true, JSON.stringify(second));
    await w.drain();
    assert.equal(w.findings({ rule: 'R8' }).length, 1);
    assert.equal(entryCount(w), 1, 'the quick exit is the one entry');
});

test('S1: the same program asking again inside the failure window is not fetched again, and the request still records an entry', async (t) => {
    const file = marker('s1c');
    const entries = new Map([[keyOf(ID(31), 'script'), { ...file, refusal: { status: 409, code: 'version_changed' } }]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    const program = prog(31, file.sha256, file.size, '/tmp/a.js');
    ask(w, program, 'relaxed');
    await w.drain();
    assert.equal(entryCount(w), 1);
    const requests = w.server.requests.length;
    w.clock.advance(10_000);
    const again = ask(w, program, 'relaxed');
    assert.equal(again.queued, false);
    assert.equal(again.reason, 'recent_failure');
    assert.equal(entryCount(w), 2, 'a suppressed request is not silent: it records its entry');
    assert.equal(w.server.requests.length, requests, 'nothing was fetched');
    // After the window the program is asked for again.
    w.clock.advance(6 * MS_MINUTE);
    assert.equal(ask(w, program, 'relaxed').queued, true);
});

// ----- S2: every requester is tried; failures are recorded for the ones that were -----

test('S2: three exited decoys and a running program asked together: the running one is scanned (R8) and only the three tried requesters have a failure entry', async (t) => {
    const file = marker('s2a');
    const gone = { ...file, refusal: { status: 409, code: 'version_changed' } };
    const entries = new Map([[keyOf(ID(11), 'script'), gone], [keyOf(ID(12), 'script'), gone], [keyOf(ID(13), 'script'), gone], [keyOf(ID(14), 'script'), file]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    for (const pid of [11, 12, 13, 14]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    assert.equal(w.scans.health().queued, 1, 'one job for the one file');
    await w.drain();
    const r8 = w.findings({ rule: 'R8' });
    assert.equal(r8.length, 1, 'pid 14 is still running with the marker file');
    assert.equal(r8[0].program.pid, 14);
    assert.equal(entryCount(w), 3, 'entries for pids 11, 12 and 13 only, none for the program that was scanned');
    assert.deepEqual(w.server.requests.map((request) => JSON.parse(request.body).id.pid), [11, 12, 13, 14]);
    assert.equal(w.scans.health().queued, 0);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_queue')[0].n, 0, 'no row is left behind');
});

test('S2: a program that asks for the file while the first one is being tried is tried next, without waiting for another request', async (t) => {
    const file = marker('s2b');
    const entries = new Map([[keyOf(ID(41), 'script'), { ...file, refusal: { status: 409, code: 'version_changed' } }], [keyOf(ID(42), 'script'), file]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    ask(w, prog(41, file.sha256, file.size, '/tmp/a.js'), 'relaxed');
    const leased = w.scans.next(HELLO).job;
    assert.deepEqual(leased.ids, [ID(41)]);
    const joined = ask(w, prog(42, file.sha256, file.size, '/tmp/b.js'), 'relaxed');
    assert.equal(joined.joined, true, 'it joins the job that the scanner holds');
    const failure = { outcome: 'version_changed', kind: 'program', detail: 'changed' };
    const answer = await w.scans.report({ jobId: leased.jobId, outcome: 'fetch_failed', fetch: failure, attempts: [{ id: ID(41), ...failure }] });
    assert.equal(answer.state, 'retry', 'the job goes on with the requester that was not tried');
    assert.equal(entryCount(w), 1, 'only the tried requester has an entry');
    assert.equal(w.scans.health().queued, 1);
    assert.equal(await w.worker.once(), true);
    assert.deepEqual(w.server.requests.map((request) => JSON.parse(request.body).id.pid), [42]);
    const r8 = w.findings({ rule: 'R8' });
    assert.equal(r8.length, 1);
    assert.equal(r8[0].program.pid, 42);
    assert.equal(entryCount(w), 1);
});

test('S2: a requester that is tried and refused for a location, or whose monitoring was switched off, does not end the job for the others', async (t) => {
    const file = marker('s2c');
    const entries = new Map([
        [keyOf(ID(51), 'script'), { ...file, refusal: { status: 403, code: 'restricted_location' } }],
        [keyOf(ID(52), 'script'), { ...file, refusal: { status: 409, code: 'monitoring_off' } }],
        [keyOf(ID(53), 'script'), { ...file, refusal: { status: 404, code: 'unknown_program' } }],
        [keyOf(ID(54), 'script'), file],
    ]);
    const w = await rig(t, { entries });
    await w.worker.once();
    for (const pid of [51, 52, 53, 54]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    await w.drain();
    assert.equal(w.findings({ rule: 'R8' }).length, 1);
    assert.equal(entryCount(w, SCAN_ENTRY.privateLocation), 1);
    assert.equal(entryCount(w), 1, 'unknown_program is an entry; monitoring_off is silent');
});

test('S2 (the 65th program): decoys fill a job, and the program that really runs the file waits in a job of its own and is scanned', async (t) => {
    const file = marker('s2d');
    const gone = { ...file, refusal: { status: 409, code: 'version_changed' } };
    const entries = new Map([[keyOf(ID(61), 'script'), gone], [keyOf(ID(62), 'script'), gone], [keyOf(ID(63), 'script'), file]]);
    const w = await rig(t, { entries, options: { requestersPerJob: 2 } });
    await w.worker.once();
    for (const pid of [61, 62]) assert.equal(ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed').queued, true);
    const third = ask(w, prog(63, file.sha256, file.size, '/tmp/m63.js'), 'relaxed');
    assert.equal(third.queued, true, 'not dropped');
    assert.equal(third.overflow, true);
    assert.equal(w.scans.health().queued, 2, 'a job for the full one and one for the program past its limit');
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_queue')[0].n, 2, 'both survive a restart');
    await w.drain();
    const r8 = w.findings({ rule: 'R8' });
    assert.equal(r8.length, 1);
    assert.equal(r8[0].program.pid, 63, 'the program that runs the file is judged');
    assert.equal(entryCount(w), 2, 'the two decoys have their entry');
    assert.equal(w.scans.health().queued, 0);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_queue')[0].n, 0);
});

test('S2 (the 65th program): when the first job scans the file, the program in the overflow job gets its result from the cache, with no second hand-over', async (t) => {
    const file = marker('s2e');
    const entries = new Map([61, 62, 63].map((pid) => [keyOf(ID(pid), 'script'), file]));
    const w = await rig(t, { entries, options: { requestersPerJob: 2 } });
    await w.worker.once();
    for (const pid of [61, 62, 63]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    assert.equal(w.scans.health().queued, 2);
    await w.drain();
    assert.equal(w.server.requests.length, 1, 'one hand-over for the file');
    const [r8] = w.findings({ rule: 'R8' });
    assert.equal(r8.count, 3, 'all three programs were judged');
    assert.equal(w.scans.stats.overflowJobs, 1);
    assert.equal(w.scans.health().queued, 0);
});

test('S2: a requester whose reader keeps failing (503) is "could not be scanned" after its three attempts, and the next requester is tried then', async (t) => {
    const file = marker('s2f');
    const entries = new Map([[keyOf(ID(71), 'script'), { ...file, refusal: { status: 503, code: 'reader_unavailable' } }], [keyOf(ID(72), 'script'), file]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    for (const pid of [71, 72]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    for (let i = 0; i < 12; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    assert.equal(w.server.requests.filter((request) => JSON.parse(request.body).id.pid === 71).length, 3, 'three attempts for the first');
    assert.equal(w.findings({ rule: 'R8' })[0]?.program.pid, 72);
    assert.equal(entryCount(w, SCAN_ENTRY.refused), 1);
    assert.equal(entryCount(w), 0);
    assert.equal(w.scans.health().queued, 0);
});

for (const [name, rule, entryFor] of [
    ['digest_mismatch', SCAN_ENTRY.unavailable, (file) => ({ ...fileEntry('other bytes entirely'), sha256: file.sha256 })],
    ['too_large', SCAN_ENTRY.refused, (file) => ({ ...file, refusal: { status: 413, code: 'too_large' } })],
]) {
    test(`S2: a requester whose transfer ends in ${name} gets its entry, and the next requester is tried (the first failure does not end the job)`, async (t) => {
        const file = marker(`s2g-${name}`);
        const w = await rig(t, { entries: new Map([[keyOf(ID(81), 'script'), entryFor(file)], [keyOf(ID(82), 'script'), file]]) });
        await w.worker.once();
        for (const pid of [81, 82]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
        await w.drain();
        assert.equal(w.findings({ rule: 'R8' })[0]?.program.pid, 82);
        assert.equal(entryCount(w, rule), 1);
        assert.equal(w.yara.state.scans.length, 1, 'only the verified bytes were scanned');
        assert.equal(w.scans.health().queued, 0);
    });
}

test('S2 (pins a decision): a failure that is not about a program (the Router refuses this caller) ends the job, and every program in it is counted as not covered', async (t) => {
    const file = marker('s2h');
    const entries = new Map([[keyOf(ID(91), 'script'), { ...file, refusal: { status: 403, code: 'caller_required' } }], [keyOf(ID(92), 'script'), file]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    for (const pid of [91, 92]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    for (let i = 0; i < 10; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    assert.deepEqual(w.server.requests.map((request) => JSON.parse(request.body).id.pid), [91, 91, 91], 'the second program is not asked: the answer would be the same');
    assert.deepEqual(w.findings(), []);
    assert.deepEqual(entryRows(w).map((row) => [row.detail, Number(row.count)]), [['fetch-error', 2]], 'a gap record for each of the two programs (one row: they share a program key)');
    const coverage = w.scans.health(w.clock.now()).coverage;
    assert.equal(coverage.counts['fetch-error'], 2, 'both programs');
    assert.equal(coverage.degraded, true);
});

test('S1/S2 (control): every refusal that the Router can give about a program is an outcome the coordinator treats per program, never a job-wide `error`', async (t) => {
    const codes = ['invalid_request', 'unknown_program', 'version_changed', 'monitoring_off', 'restricted_location', 'too_large', 'reader_unavailable', 'read_timeout'];
    let table = null;
    try {
        table = (await import(pathToFileURL(path.join(PLOINKY_ROOT, 'cli/server/workspaceProcesses/fileAccess.mjs')).href)).REFUSAL_STATUS;
    } catch { /* the Router's source is not mounted */ }
    if (table) assert.deepEqual(Object.keys(table).sort(), [...codes].sort(), "the Router's refusal table is the list this test knows");
    else t.diagnostic('Ploinky fileAccess.mjs is not importable: the literal list is checked');
    for (const code of codes) {
        // invalid_request is about the request this client built (its id or fingerprint is malformed), which the Router's own
        // stream never produces; every other code is about the program, its file or the reader.
        if (code === 'invalid_request') assert.equal(kindOf(code), 'error');
        else assert.notEqual(kindOf(code), 'error', code);
        assert.ok(Object.hasOwn(OUTCOMES, code));
    }
    // The ones that are about the caller or the host stay job-wide errors.
    for (const code of ['caller_required', 'access_denied', 'request_too_large']) assert.equal(kindOf(code), 'error', code);
});

// ----- S3: a drop is a recorded gap, never silent -----

test('S3: past the queue limit the new file gets a "scan unavailable" record (no finding), the coverage is degraded and health says why', async (t) => {
    const file = marker('s3a');
    const w = await rig(t, { options: { queueLimit: 2 } });
    await w.worker.once();
    assert.deepEqual(w.scans.health().coverage, { degraded: false, reasons: [], counts: {}, lastAt: {}, windowMs: MS_DAY });
    ask(w, prog(71, 'a'.repeat(64), 5, '/tmp/x1.js'));
    ask(w, prog(72, 'b'.repeat(64), 5, '/tmp/x2.js'));
    const third = ask(w, prog(73, file.sha256, file.size, '/tmp/m.js'));
    assert.equal(third.queued, false);
    assert.equal(third.reason, 'queue_full');
    assert.deepEqual(entryRows(w).map((row) => [row.kind, row.detail, Number(row.count)]), [[SCAN_ENTRY.unavailable, 'queue-full', 1]]);
    assert.deepEqual(w.findings(), [], 'an overloaded scanner is not a Medium finding about the program, even for a strict agent');
    const health = w.scans.health(w.clock.now());
    assert.equal(health.coverage.degraded, true);
    assert.deepEqual(health.coverage.reasons, ['queue-full']);
    assert.equal(health.coverage.counts['queue-full'], 1);
    assert.equal(health.coverage.lastAt['queue-full'], w.clock.now());
    // The mark is for a day, not forever.
    w.clock.advance(MS_DAY + 1);
    const later = w.scans.health(w.clock.now()).coverage;
    assert.equal(later.degraded, false);
    assert.deepEqual(later.reasons, []);
    assert.equal(later.counts['queue-full'], 1, 'the count stays');
});

test('S3: a finding that was already raised for the dropped program learns that its file was not scanned', async (t) => {
    const file = marker('s3b');
    const w = await rig(t, { options: { queueLimit: 1 } });
    await w.worker.once();
    ask(w, prog(75, 'c'.repeat(64), 5, '/tmp/x1.js'));
    const saved = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k75', severity: 'high', title: 'tmp', facts: {}, at: w.clock.now() });
    ask(w, prog(76, file.sha256, file.size, '/tmp/m.js'), 'strict', { findingIds: [saved.id] });
    assert.equal(w.store.getFinding(saved.id).scan.state, 'unavailable');
    assert.equal(w.store.getFinding(saved.id).scan.reason, 'queue-full');
});

test('S3: the busy limit runs from the first busy answer, not from the moment the job was queued', async (t) => {
    const file = marker('s3c');
    const key = keyOf(ID(81), 'script');
    const w = await rig(t, { entries: new Map([[key, { ...file, refusal: { status: 429, code: 'too_many_files' } }]]) });
    ask(w, prog(81, file.sha256, file.size, '/tmp/m.js'));
    // The scanner starts eleven minutes after the request (a restart, a long scan of another file).
    w.clock.advance(11 * MS_MINUTE);
    assert.equal(await w.worker.once(), true);
    assert.equal(w.scans.stats.dropped, 0, 'the first busy answer does not end a job that waited in the queue');
    assert.equal(w.scans.health().queued, 1);
    assert.deepEqual(entryRows(w), []);
    for (let i = 0; i < 12; i += 1) { w.clock.advance(MS_MINUTE); await w.drain(3); }
    assert.equal(w.scans.health().queued, 0);
    assert.equal(w.scans.stats.dropped, 1);
    assert.deepEqual(w.findings(), [], 'still never a finding');
    assert.deepEqual(entryRows(w).map((row) => row.detail), ['busy-timeout']);
    const coverage = w.scans.health(w.clock.now()).coverage;
    assert.equal(coverage.degraded, true);
    assert.ok(coverage.reasons.includes('busy-timeout'));
});

test('S3: jobs that the reload cannot hold are recorded and counted, not only counted', async (t) => {
    const w = await rig(t, { options: { queueLimit: 10 } });
    await w.worker.once();
    const set = [0, 1, 2].map((n) => fileEntry(`reload ${n}`));
    set.forEach((file, index) => ask(w, prog(90 + index, file.sha256, file.size, `/tmp/r${index}.js`)));
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_queue')[0].n, 3);
    const again = createScanCoordinator({ store: w.store, now: w.clock.now, env: w.env, root: w.dir, self: SELF, options: { queueLimit: 1 } });
    const started = await again.start();
    assert.equal(started.queue.overflow, 2);
    assert.equal(entryCount(w), 2, 'the two programs whose jobs were lost have their entry');
    assert.deepEqual(entryRows(w).map((row) => row.detail), ['queue-full', 'queue-full']);
    assert.equal(again.health(w.clock.now()).coverage.counts['queue-full'], 2);
    assert.equal(again.health(w.clock.now()).coverage.degraded, true);
});

test('S3: past the row limit of an agent the gaps are counted in one row, not one row for every program', async (t) => {
    const w = await rig(t, { options: { queueLimit: 1, gapRowsPerAgent: 2 } });
    await w.worker.once();
    ask(w, prog(100, 'e'.repeat(64), 5, '/tmp/x0.js'));
    for (let n = 1; n <= 5; n += 1) ask(w, prog(100 + n, `${n}`.repeat(64), 5, `/tmp/x${n}.js`));
    const rows = w.rows('SELECT key, count FROM scan_entries ORDER BY key');
    assert.equal(rows.length, 3, 'two programs by name and one row for the rest');
    assert.equal(rows.reduce((sum, row) => sum + Number(row.count), 0), 5, 'every drop is counted');
    assert.deepEqual(rows.filter((row) => row.key.startsWith('(many programs')).map((row) => [row.key, Number(row.count)]), [['(many programs: queue-full)', 3]]);
    assert.equal(w.scans.health(w.clock.now()).coverage.counts['queue-full'], 5);
});

test('S3: a job dropped for a problem of the request (not of the file) is a coverage count and a gap record, never a finding', async (t) => {
    const file = fileEntry('some file');
    const w = await rig(t, { entries: new Map([[keyOf(ID(95), 'script'), { ...file, refusal: { status: 403, code: 'caller_required' } }]]) });
    await w.worker.once();
    ask(w, prog(95, sha256Of('auth95'), file.size, '/tmp/auth95.js'));
    for (let i = 0; i < 10; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    assert.deepEqual(entryRows(w).map((row) => [row.detail, Number(row.count)]), [['fetch-error', 1]], 'a gap record, no other entry');
    assert.deepEqual(w.findings(), []);
    const coverage = w.scans.health(w.clock.now()).coverage;
    assert.equal(coverage.degraded, true);
    assert.deepEqual(coverage.reasons, ['fetch-error']);
});

// ----- S4: the cache is used only for a rule-set version that the scanner has confirmed -----

test('S4: after a restart a request made before the first heartbeat is not answered from the cache of the old rule set; the new version scans it', async (t) => {
    const file = fileEntry('console.log("clean under v1")\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(41), 'script'), file], [keyOf(ID(42), 'script'), file]]), yaraOptions: { ruleSetVersion: 'v1' } });
    await w.worker.once();
    ask(w, prog(41, file.sha256, file.size, '/tmp/c.js'), 'relaxed');
    await w.drain();
    assert.equal(w.scans.stats.scanned, 1);
    // A fresh coordinator on the same database stands in for the restarted core.
    const again = createScanCoordinator({ store: w.store, now: w.clock.now, env: w.env, root: w.dir, self: SELF });
    await again.start();
    const before = again.request({ program: prog(42, file.sha256, file.size, '/tmp/c.js'), which: 'script', agent: AGENT, state: state('relaxed'), ctx: ctx('relaxed'), at: w.clock.now() });
    assert.equal(before.queued, true, JSON.stringify(before));
    assert.notEqual(before.reason, 'cached');
    const job = again.next({ ...HELLO, ruleSetVersion: 'v2' });
    assert.equal(again.ruleSetVersion, 'v2');
    assert.ok(job.job, 'the file is fetched for the new rule set');
    assert.equal(job.job.sha256, file.sha256);
});

test('S4: when the first heartbeat confirms the same version, the queued request is answered from the cache without a fetch', async (t) => {
    const file = fileEntry('console.log("clean under v1, again")\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(43), 'script'), file]]), yaraOptions: { ruleSetVersion: 'v1' } });
    await w.worker.once();
    ask(w, prog(43, file.sha256, file.size, '/tmp/c.js'), 'relaxed');
    await w.drain();
    const again = createScanCoordinator({ store: w.store, now: w.clock.now, env: w.env, root: w.dir, self: SELF });
    await again.start();
    const before = again.request({ program: prog(44, file.sha256, file.size, '/tmp/d.js'), which: 'script', agent: AGENT, state: state('relaxed'), ctx: ctx('relaxed'), at: w.clock.now() });
    assert.equal(before.queued, true);
    assert.equal(again.stats.cachedHits, 0, 'not before a heartbeat');
    const job = again.next({ ...HELLO, ruleSetVersion: 'v1' });
    assert.equal(job.job, null, 'nothing to fetch: the confirmed version has the result');
    assert.equal(again.stats.cachedHits, 1);
    assert.equal(again.queueLength(), 0);
});

// ----- A2: the delete is audited before the files go -----

async function keptCopy(t, tag) {
    const file = marker(tag);
    const w = await rig(t, { entries: new Map([[keyOf(ID(101), 'script'), file]]) });
    ask(w, prog(101, file.sha256, file.size, '/tmp/del.js'));
    await w.drain();
    const [finding] = w.findings({ rule: 'R8' });
    assert.equal(finding.scan.evidence.state, 'stored');
    const copy = path.join(evidenceDirectory(w.dir), file.sha256);
    return { w, file, finding, copy, call: (args) => w.core.dispatch({ op: 'security_monitor_evidence_delete', args, actor: admin }) };
}

test('A2: "delete intended" and the finding\'s expiry are written, in one transaction, while the file is still there; the result is recorded after', async (t) => {
    const { w, file, finding, copy, call } = await keptCopy(t, 'a2a');
    const original = w.scans.evidence.remove;
    const seen = [];
    w.scans.evidence.remove = async (sha256) => {
        seen.push({
            sha256,
            intended: w.store.listAudit({ action: 'evidence.delete.intended' }).length,
            result: w.store.listAudit({ action: 'evidence.delete' }).length,
            view: w.store.getFinding(finding.id).scan.evidence.state,
            fileThere: await fs.access(copy).then(() => true, () => false),
            inTransaction: w.store.db.isTransaction,
        });
        return original(sha256);
    };
    assert.deepEqual(await call({ findingId: finding.id }), { deleted: [file.sha256] });
    assert.equal(seen.length, 1);
    assert.deepEqual({ ...seen[0], inTransaction: undefined }, { sha256: file.sha256, intended: 1, result: 0, view: 'deleted', fileThere: true, inTransaction: undefined });
    assert.equal(seen[0].inTransaction, false, 'the files are removed outside the transaction');
    assert.equal(await fs.access(copy).then(() => true, () => false), false);
    const intended = w.store.listAudit({ action: 'evidence.delete.intended' });
    const result = w.store.listAudit({ action: 'evidence.delete' });
    assert.equal(intended.length, 1);
    assert.equal(result.length, 1);
    assert.equal(intended[0].actor.name, 'ana');
    assert.equal(intended[0].subject, file.sha256);
    assert.ok(Number(intended[0].id) < Number(result[0].id), 'intent first, result after');
});

test('A2: a removal that fails midway leaves the intent and a failure row, and the error reaches the administrator', async (t) => {
    const { w, finding, call } = await keptCopy(t, 'a2b');
    w.scans.evidence.remove = async () => { throw Object.assign(new Error('disk gone'), { code: 'EIO' }); };
    await assert.rejects(() => call({ findingId: finding.id }), (error) => error.code === 'EIO');
    assert.equal(w.store.listAudit({ action: 'evidence.delete.intended' }).length, 1);
    assert.equal(w.store.listAudit({ action: 'evidence.delete.failed' }).length, 1);
    assert.equal(w.store.listAudit({ action: 'evidence.delete' }).length, 0, 'no success is claimed');
});

test('A2 (control): a request that finds nothing to delete writes no audit row at all', async (t) => {
    const w = await rig(t);
    await assert.rejects(() => w.core.dispatch({ op: 'security_monitor_evidence_delete', args: { sha256: 'f'.repeat(64) }, actor: admin }), (error) => error.code === 'not_found');
    assert.equal(w.store.listAudit({}).filter((row) => row.action.startsWith('evidence.delete')).length, 0);
});

// ----- R-short: the whole chunk is written, and the scratch file has the verified size -----

async function fetchThrough(t, { wrapHandle, size = 6000 }) {
    const directory = await tempDir(t, 'sm-short-');
    const entry = fileEntry(Buffer.alloc(size, 7));
    const id = { pid: 4242, start: 777, gen: 1 };
    const server = await startFileServer(t, { entries: new Map([[keyOf(id, 'exe'), entry]]) });
    const scratch = createScratch({ dir: path.join(directory, 'scratch') });
    await scratch.ensure();
    const fsImpl = { ...fs, open: async (...args) => wrapHandle(await fs.open(...args)) };
    const client = createRouterFiles({ env: server.env, signImpl: createSigner().sign, idleMs: 2000, fsImpl });
    const result = await client.fetchVerified({ id, which: 'exe', sha256: entry.sha256, scratch });
    return { result, entry, scratch, left: await fs.readdir(scratch.dir) };
}

test('R-short: a write that takes only part of a chunk is repeated until the chunk is on disk', async (t) => {
    const { result, entry, left } = await fetchThrough(t, {
        wrapHandle: (handle) => ({
            write: (buffer, offset = 0, length = buffer.length - offset) => handle.write(buffer, offset, Math.min(length, 7)),
            close: () => handle.close(),
        }),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(sha256Of(await fs.readFile(result.path)), entry.sha256, 'the file on disk is the verified file');
    assert.equal((await fs.stat(result.path)).size, entry.size);
    assert.deepEqual(left, [path.basename(result.path)]);
});

test('R-short: a write that makes no progress is a scratch error, and nothing stays in scratch', async (t) => {
    const { result, left } = await fetchThrough(t, {
        wrapHandle: (handle) => ({ write: async () => ({ bytesWritten: 0 }), close: () => handle.close() }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'scratch_error');
    assert.equal(result.kind, 'error');
    assert.deepEqual(left, []);
});

test('R-short: a scratch file whose size is not the verified byte count is refused before it is scanned, and removed', async (t) => {
    const { result, left } = await fetchThrough(t, {
        // Reports every byte as written but keeps the first half of each chunk.
        wrapHandle: (handle) => ({
            write: async (buffer, offset = 0, length = buffer.length - offset) => { await handle.write(buffer, offset, Math.floor(length / 2)); return { bytesWritten: length }; },
            close: () => handle.close(),
        }),
    });
    assert.equal(result.ok, false, 'a short file is never handed to the scanner');
    assert.equal(result.outcome, 'scratch_error');
    assert.match(result.detail, /size/);
    assert.deepEqual(left, []);
});

// ----- follow-up of the delta review: gaps are made up, and survive a restart -----

const gapQueue = (w) => w.rows('SELECT reason, which FROM scan_gap_queue ORDER BY id');
const pidsOf = (w) => w.server.requests.map((request) => JSON.parse(request.body).id.pid);

test('F1: a program that missed the queue is scanned once the queue has room again, and raises R8', async (t) => {
    const clean = [0, 1].map((n) => fileEntry(`clean ${n}\n`));
    const file = marker('f1a');
    const entries = new Map([[keyOf(ID(111), 'script'), clean[0]], [keyOf(ID(112), 'script'), clean[1]], [keyOf(ID(113), 'script'), file]]);
    const w = await rig(t, { entries, options: { queueLimit: 2 } });
    await w.worker.once();
    ask(w, prog(111, clean[0].sha256, clean[0].size, '/tmp/c0.js'));
    ask(w, prog(112, clean[1].sha256, clean[1].size, '/tmp/c1.js'));
    assert.equal(ask(w, prog(113, file.sha256, file.size, '/tmp/m.js')).reason, 'queue_full');
    assert.deepEqual(w.findings(), []);
    assert.equal(gapQueue(w).length, 1, 'the program is kept for later');
    await w.drain();
    const [r8] = w.findings({ rule: 'R8' });
    assert.ok(r8, 'the flooded program is scanned once there is room');
    assert.equal(r8.program.pid, 113);
    assert.deepEqual(pidsOf(w).sort(), [111, 112, 113]);
    assert.equal(gapQueue(w).length, 0);
    assert.equal(w.scans.health().queued, 0);
});

test('F1: the programs are kept in the database: a restarted coordinator queues them when it has room', async (t) => {
    const file = marker('f1b');
    const w = await rig(t, { entries: new Map([[keyOf(ID(121), 'script'), file]]), options: { queueLimit: 1 } });
    await w.worker.once();
    ask(w, prog(120, 'a'.repeat(64), 5, '/tmp/x.js'));
    ask(w, prog(121, file.sha256, file.size, '/tmp/m.js'));
    assert.equal(gapQueue(w).length, 1);
    const again = createScanCoordinator({ store: w.store, now: w.clock.now, env: w.env, root: w.dir, self: SELF, options: { queueLimit: 1 } });
    await again.start();
    // The first program's own job is reloaded first: the queue is full again.
    assert.equal(again.queueLength(), 1);
    const first = again.next(HELLO).job;
    assert.equal(first.sha256, 'a'.repeat(64));
    const gone = { outcome: 'unknown_program', kind: 'program', detail: 'gone' };
    await again.report({ jobId: first.jobId, outcome: 'fetch_failed', fetch: gone, attempts: [{ id: ID(120), ...gone }] });
    const second = again.next(HELLO).job;
    assert.equal(second?.sha256, file.sha256, 'the program that missed the queue before the restart is fetched');
    assert.deepEqual(second.ids, [ID(121)]);
});

test('F1: at most the free room is used in a pass, the oldest first', async (t) => {
    const w = await rig(t, { options: { queueLimit: 2 } });
    await w.worker.once();
    const shas = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) => letter.repeat(64));
    shas.forEach((sha, index) => ask(w, prog(130 + index, sha, 5, `/tmp/g${index}.js`)));
    assert.equal(w.scans.health().queued, 2);
    assert.equal(gapQueue(w).length, 4);
    // The scanner takes the first job and reports it: one place is free.
    const job = w.scans.next(HELLO).job;
    assert.equal(job.sha256, shas[0]);
    await w.scans.report({ jobId: job.jobId, outcome: 'scanned', rulesVersion: 'forge-test:aaaa', bytes: 5, matches: [] });
    assert.equal(w.scans.health().queued, 1);
    await w.scans.maintain(w.clock.now());
    assert.equal(w.scans.health().queued, 2, 'one place was free, one program was queued');
    assert.equal(gapQueue(w).length, 3);
    const next = w.scans.next(HELLO).job;
    assert.equal(next.sha256, shas[1]);
    await w.scans.report({ jobId: next.jobId, outcome: 'scanned', rulesVersion: 'forge-test:aaaa', bytes: 5, matches: [] });
    await w.scans.maintain(w.clock.now());
    const third = w.scans.next(HELLO).job;
    assert.equal(third.sha256, shas[2], 'the oldest gap came first');
});

test('F1: a program that has exited by the time it is asked again goes through the normal "scan unavailable" path, and is not kept', async (t) => {
    const file = marker('f1d');
    const w = await rig(t, { entries: new Map(), options: { queueLimit: 1 } });
    await w.worker.once();
    ask(w, prog(140, 'a'.repeat(64), 5, '/tmp/x.js'), 'relaxed');
    ask(w, prog(141, file.sha256, file.size, '/tmp/m.js'), 'relaxed');
    assert.equal(gapQueue(w).length, 1);
    await w.drain();
    assert.equal(gapQueue(w).length, 0);
    assert.deepEqual(w.findings(), []);
    assert.ok(entryRows(w).some((row) => row.detail !== 'queue-full'), 'the usual entry, with the reason the Router gave');
    assert.equal(w.scans.health().queued, 0);
});

test('F2: a job that ends on an error leaves a "scan unavailable" gap record for each program that was in it', async (t) => {
    const file = marker('f2');
    const entries = new Map([[keyOf(ID(151), 'script'), { ...file, refusal: { status: 403, code: 'caller_required' } }]]);
    const w = await rig(t, { entries });
    await w.worker.once();
    for (const pid of [151, 152, 153]) ask(w, prog(pid, file.sha256, file.size, `/tmp/m${pid}.js`), 'relaxed');
    for (let i = 0; i < 10; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    assert.deepEqual(entryRows(w).map((row) => [row.kind, row.detail, Number(row.count)]), [[SCAN_ENTRY.unavailable, 'fetch-error', 3]]);
    assert.deepEqual(w.findings(), []);
    assert.equal(w.scans.health(w.clock.now()).coverage.counts['fetch-error'], 3);
});

test('F3: a restart does not clear the degraded coverage while the gap is inside the window', async (t) => {
    const w = await rig(t, { options: { queueLimit: 1 } });
    await w.worker.once();
    ask(w, prog(160, 'a'.repeat(64), 5, '/tmp/x.js'));
    ask(w, prog(161, 'b'.repeat(64), 5, '/tmp/y.js'));
    const gapAt = w.clock.now();
    assert.equal(w.scans.health(w.clock.now()).coverage.degraded, true);
    w.clock.advance(60 * MS_MINUTE);
    const again = createScanCoordinator({ store: w.store, now: w.clock.now, env: w.env, root: w.dir, self: SELF });
    const coverage = again.health(w.clock.now()).coverage;
    assert.equal(coverage.degraded, true);
    assert.deepEqual(coverage.reasons, ['queue-full']);
    assert.equal(coverage.counts['queue-full'], 1);
    assert.equal(coverage.lastAt['queue-full'], gapAt);
    w.clock.advance(MS_DAY);
    assert.equal(again.health(w.clock.now()).coverage.degraded, false, 'the window still ends');
});

test('F4: the per-agent count of gap rows follows the retention: rows that were deleted make room for new ones', async (t) => {
    const w = await rig(t, { options: { queueLimit: 1, gapRowsPerAgent: 2 } });
    await w.worker.once();
    ask(w, prog(170, 'a'.repeat(64), 5, '/tmp/x.js'));
    for (const n of [1, 2, 3]) ask(w, prog(170 + n, `${n}`.repeat(64), 5, `/tmp/g${n}.js`));
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_entries')[0].n, 3, 'two by name and the aggregate');
    w.clock.advance(31 * MS_DAY);
    await w.scans.maintain(w.clock.now());
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_entries')[0].n, 0, 'retention removed them');
    assert.equal(gapQueue(w).length, 0, 'and the programs kept for later, which are long gone');
    ask(w, prog(180, 'c'.repeat(64), 5, '/tmp/n1.js'));
    ask(w, prog(181, 'd'.repeat(64), 5, '/tmp/n2.js'));
    assert.deepEqual(w.rows('SELECT key FROM scan_entries').map((row) => row.key).filter((key) => key.startsWith('(many programs')), [], 'named again, not aggregated');
});


test('evidence delete reports a real filesystem EIO and keeps the copy retryable', async (t) => {
    let failing = false;
    const evidenceFs = { ...fs, rm: async (target, options) => {
        if (failing && /^[a-f0-9]{64}$/.test(path.basename(target))) throw Object.assign(new Error('disk error'), { code: 'EIO' });
        return fs.rm(target, options);
    } };
    const file = marker('real-eio');
    const w = await rig(t, { entries: new Map([[keyOf(ID(701), 'script'), file]]), evidenceFs });
    ask(w, prog(701, file.sha256, file.size, '/tmp/real-eio.js'));
    await w.drain();
    const [finding] = w.findings({ rule: 'R8' });
    failing = true;
    const call = () => w.core.dispatch({ op: 'security_monitor_evidence_delete', args: { findingId: finding.id }, actor: admin });
    await assert.rejects(call, { code: 'EIO' });
    assert.equal(w.store.listAudit({ action: 'evidence.delete.failed' }).length, 1);
    assert.equal(w.store.listAudit({ action: 'evidence.delete' }).length, 0);
    assert.equal(w.scans.evidence.usage().bytes, file.size);
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256), [Number(finding.id)]);
    assert.equal(await fs.access(path.join(evidenceDirectory(w.dir), file.sha256)).then(() => true, () => false), true);
    failing = false;
    assert.deepEqual(await call(), { deleted: [file.sha256] });
});
