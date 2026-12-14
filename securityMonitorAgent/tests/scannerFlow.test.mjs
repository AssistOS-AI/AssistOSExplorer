// The scanner end to end inside this agent: the real core (store, IPC socket, ops), the real coordinator, the real worker, the
// real Router client against a local Router stand-in that hands bytes over through Ploinky's fileResponse.mjs, and a stand-in
// for the YARA binary (the real one is tested in scannerYara.test.mjs and scannerRealYara.test.mjs).
//
// The processor's hook is `scans.request(...)`; these tests call it the way the processor will, with the findings the
// processor would already have raised. Plan checks covered (the [4] parts that this agent decides): A2, A8, A21, A27, A28, A30.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import { createScratch, evidenceDirectory, scratchDirectory } from '../lib/evidence.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { createRouterFiles } from '../lib/routerFiles.mjs';
import { MS_DAY } from '../lib/settings.mjs';
import { scansFor, SCAN_ENTRY } from '../lib/scanner/coordinator.mjs';
import { SCANNER_MIGRATIONS } from '../lib/scanner/migrations.mjs';
import { createScannerWorker } from '../lib/scanner/worker.mjs';
import { scannerOps } from '../lib/ops/scanner.mjs';
import { startCore } from '../server/core.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { MARKER_STRING, createSigner, fakeYara, fileEntry, keyOf, patternEntry, sha256Of, startFileServer } from './scannerHelpers.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_evidence_delete', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/testAgent';
const SECRET = 'test-secret';

async function rig(t, { evidenceLimitBytes = 1024 * 1024, entries = new Map(), yaraOptions = {}, options = {}, onFindings = undefined } = {}) {
    const dir = await tempDir(t, 'sm-flow-');
    const clock = createClock();
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: SELF };
    const socketPath = path.join(dir, 'c.sock');
    // Today the core is not wired to the scanner: the migrations and the ops are passed in, and the coordinator is made here
    // with the options of the test. Once core.mjs makes it itself (`scanOptions`, the shared change in the Phase 4 report) the
    // same options reach it that way and `scansFor` returns the one it made.
    const scanOptions = { now: clock.now, env, root: dir, self: SELF, evidenceLimitBytes, options, ...(onFindings ? { onFindings } : {}) };
    const core = await startCore({
        env, now: clock.now, startStream: false, timers: false, migrations: SCANNER_MIGRATIONS, extraOps: scannerOps, socketPath, secret: SECRET, scanOptions,
    });
    t.after(() => core.stop());
    const scans = scansFor(core.store, scanOptions);
    const server = await startFileServer(t, { entries });
    const signer = createSigner();
    const yara = fakeYara(yaraOptions);
    const scratch = createScratch({ dir: scratchDirectory(dir) });
    const worker = createScannerWorker({
        ipc: createIpcClient({ actor: { kind: 'internal', name: 'scanner' }, socketPath, secret: SECRET }),
        routerFiles: createRouterFiles({ env: server.env, signImpl: signer.sign, idleMs: 2000 }),
        yara, scratch, evidenceDir: evidenceDirectory(dir), sleep: async () => {}, workerId: 'w1',
    });
    const drain = async (max = 100) => { let n = 0; while (n < max && await worker.once()) n += 1; return n; };
    const findings = (filter = {}) => core.store.listFindings({ limit: 500, ...filter });
    const rows = (sql, ...args) => core.store.db.prepare(sql).all(...args);
    return { dir, clock, core, scans, server, signer, yara, scratch, worker, drain, findings, rows, entries, store: core.store };
}

const scratchList = (w) => fs.readdir(scratchDirectory(w.dir)).catch(() => []);
const ID = (pid = 500, gen = 1, start = 900) => ({ pid, start, gen });

function programOf({ pid = 500, gen = 1, start = 900, which = 'script', bytes, sha256, scriptPath = '/tmp/job.sh', exePath = '/usr/bin/sh', location = 'temp', origin = 'tree', nested = false, scriptFingerprint = undefined } = {}) {
    const fingerprint = scriptFingerprint ?? (sha256 ? { sha256, bytes } : undefined);
    const base = {
        pid, ppid: 1, start, gen, name: 'sh', origin, nested, uid: 0,
        owner: { kind: 'agent', agent: AGENT, container: 'c1', instance: 'i1', enableGeneration: 1, imageRef: 'img:1', imageId: 'sha256:aa', canary: false },
        cmd: { text: `sh ${scriptPath}`, rawLength: 12, args: 2, truncated: false },
        signals: {},
        exe: { path: exePath, deleted: false, dirWorldWritable: false, location: 'agent-root' },
        script: { status: 'none' },
    };
    if (which === 'script') base.script = { status: 'found', path: scriptPath, location, dirWorldWritable: false, ...(fingerprint ? { fingerprint } : {}) };
    else base.exe = { ...base.exe, path: exePath, ...(fingerprint ? { fingerprint } : {}) };
    return base;
}

const strictState = (extra = {}) => ({
    mode: 'strict', ownerKind: 'agent', origin: 'tree', nested: false, learningUntil: null,
    known: { exact: () => false, byExe: () => false, byName: () => [] }, ...extra,
});
const ctxOf = (extra = {}) => ({ mode: 'strict', ownerKind: 'agent', exceptions: new Set(), knownByName: () => [], knownBad: new Set(), r6Enabled: true, ...extra });

const markerFile = (extra = '') => fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n${extra}`);

function ask(w, program, which, extra = {}) {
    return w.scans.request({ program, which, agent: AGENT, state: strictState(), ctx: ctxOf(), at: w.clock.now(), ...extra });
}

// Brings the coordinator to the state of a running scanner: one heartbeat, as the worker's first call.
async function announce(w) {
    await w.worker.once();
}

test('A2 [4]: a marker script is fetched, verified, scanned and raises a High R8 finding with an evidence copy of the same SHA-256, in seconds', async (t) => {
    const file = markerFile();
    const w = await rig(t, { entries: new Map([[keyOf(ID(), 'script'), file]]) });
    const started = Date.now();
    const program = programOf({ bytes: file.size, sha256: file.sha256 });
    assert.equal(ask(w, program, 'script').queued, true);
    assert.equal(await w.drain(), 1);
    assert.ok(Date.now() - started < 30_000, 'within 30 seconds');
    const [finding] = w.findings({ rule: 'R8' });
    assert.ok(finding, 'an R8 finding');
    assert.equal(finding.severity, 'high');
    assert.equal(finding.agent, AGENT);
    assert.equal(finding.facts.which, 'script');
    assert.equal(finding.facts.sha256, file.sha256);
    assert.deepEqual(finding.facts.rules.map((rule) => [rule.namespace, rule.rule, rule.author, rule.license]), [['secmon_test', 'secmon_test_marker', 'container-image-builds', 'test-only']]);
    assert.equal(finding.scan.state, 'matched');
    assert.equal(finding.scan.evidence.state, 'stored');
    assert.equal(finding.scan.rulesVersion, 'forge-test:aaaa');
    assert.equal(finding.program.script.path, '/tmp/job.sh');
    // The copy: named by the fingerprint, with exactly the fingerprint's SHA-256, mode 0600.
    const copy = path.join(evidenceDirectory(w.dir), file.sha256);
    assert.equal(sha256Of(await fs.readFile(copy)), file.sha256);
    assert.equal((await fs.stat(copy)).mode & 0o7777, 0o600);
    assert.deepEqual(await scratchList(w), [], 'nothing left in scratch');
    assert.equal(w.scans.evidence.has(file.sha256), true);
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256), [Number(finding.id)]);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 1);
    assert.equal(w.server.requests.length, 1);
    assert.deepEqual(JSON.parse(w.server.requests[0].body), { action: 'file', id: ID(), which: 'script', sha256: file.sha256 });
});

test('A21 [4]: a script started through a link is read by the Router; the R8 finding names the path the program ran', async (t) => {
    const file = markerFile('# reached through a link\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(7), 'script'), file]]) });
    const program = programOf({ pid: 7, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/run-me' });
    ask(w, program, 'script');
    await w.drain();
    const [finding] = w.findings({ rule: 'R8' });
    assert.equal(finding.severity, 'high');
    assert.equal(finding.program.script.path, '/tmp/run-me');
    assert.equal(finding.scan.matches[0].rule, 'secmon_test_marker');
});

test('A8 [4]: an executable whose program has already exited is still fetched and scanned; clean and untied it leaves nothing behind', async (t) => {
    const file = fileEntry(Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(5000, 1)]));
    const w = await rig(t, { entries: new Map([[keyOf(ID(31), 'exe'), file]]) });
    // The program is gone from the processor; the request carries its own snapshot, and the Router serves the held descriptor.
    const program = programOf({ pid: 31, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: '/tmp/two-second-tool' });
    ask(w, program, 'exe');
    assert.equal(await w.drain(), 1);
    assert.equal(w.findings().length, 0);
    assert.deepEqual(await scratchList(w), [], 'a clean file is deleted right after the scan');
    assert.deepEqual(await fs.readdir(evidenceDirectory(w.dir)).catch(() => []), []);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 1);
    assert.equal(w.yara.state.scans.length, 1);
});

test('A8 [4]: a clean file tied to a finding (R2, temp directory) is kept as evidence and the finding says it was scanned clean', async (t) => {
    const file = fileEntry(Buffer.alloc(3000, 4));
    const w = await rig(t, { entries: new Map([[keyOf(ID(32), 'exe'), file]]) });
    const program = programOf({ pid: 32, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: '/tmp/x' });
    const r2 = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k', severity: 'high', title: 'tmp', at: w.clock.now() });
    ask(w, program, 'exe', { findingIds: [r2.id] });
    await w.drain();
    const finding = w.store.getFinding(r2.id);
    assert.equal(finding.scan.state, 'clean');
    assert.equal(finding.scan.evidence.state, 'stored');
    assert.equal(w.findings({ rule: 'R8' }).length, 0);
    assert.equal(sha256Of(await fs.readFile(path.join(evidenceDirectory(w.dir), file.sha256))), file.sha256);
});

test('A27 [4]: two scan results under one pid (two generations), one of them tied to a High R1 finding', async (t) => {
    const before = fileEntry('the first program of pid 77');
    const after = markerFile('# the second program, planted after exec\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(77, 1), 'exe'), before], [keyOf(ID(77, 2), 'exe'), after]]) });
    const r1 = w.store.upsertFinding({ agent: AGENT, rule: 'R1', key: 'k77', severity: 'high', title: 'deleted', at: w.clock.now() });
    ask(w, programOf({ pid: 77, gen: 1, which: 'exe', bytes: before.size, sha256: before.sha256 }), 'exe');
    ask(w, programOf({ pid: 77, gen: 2, which: 'exe', bytes: after.size, sha256: after.sha256, exePath: '/tmp/planted' }), 'exe', { findingIds: [r1.id] });
    assert.equal(await w.drain(), 2);
    const results = w.rows('SELECT sha256 FROM scan_results ORDER BY sha256').map((row) => row.sha256);
    assert.deepEqual(results, [before.sha256, after.sha256].sort());
    assert.equal(w.findings({ rule: 'R8' }).length, 1, 'only the second generation matches');
    assert.equal(w.findings({ rule: 'R8' })[0].facts.sha256, after.sha256);
    const requested = w.server.requests.map((request) => JSON.parse(request.body).id.gen).sort();
    assert.deepEqual(requested, [1, 2], 'each generation is asked for by its own identity');
    assert.equal(w.store.getFinding(r1.id).scan.state, 'matched');
});

test('A28 [4]: for a strict agent\'s own-tree program the three scan entries are Medium findings', async (t) => {
    const privateScript = fileEntry('private data script');
    const replaced = fileEntry('replaced between sighting and request');
    const entries = new Map([
        [keyOf(ID(1), 'script'), { ...privateScript, refusal: { status: 403, code: 'restricted_location' } }],
        [keyOf(ID(3), 'script'), { ...replaced, refusal: { status: 409, code: 'version_changed' } }],
    ]);
    const w = await rig(t, { entries });
    ask(w, programOf({ pid: 1, bytes: privateScript.size, sha256: privateScript.sha256, scriptPath: '/root/private.sh', location: 'private-home' }), 'script');
    ask(w, programOf({ pid: 2, scriptPath: '/root/unreadable.sh', location: 'agent-root', scriptFingerprint: { unavailable: 'refused', reason: 'refused: permission denied' } }), 'script');
    ask(w, programOf({ pid: 3, bytes: replaced.size, sha256: replaced.sha256, scriptPath: '/tmp/swapped.sh' }), 'script');
    // The first two entries are decided before any scan; the replaced script needs the Router's answer.
    await announce(w);
    await w.drain();
    const byRule = Object.fromEntries(w.findings().map((finding) => [finding.rule, finding]));
    assert.deepEqual(Object.keys(byRule).sort(), [SCAN_ENTRY.privateLocation, SCAN_ENTRY.refused, SCAN_ENTRY.unavailable].sort());
    for (const finding of Object.values(byRule)) assert.equal(finding.severity, 'medium');
    assert.equal(byRule[SCAN_ENTRY.privateLocation].title, 'Script in a private data location: fingerprinted, not scanned');
    assert.equal(byRule[SCAN_ENTRY.refused].title, 'Script could not be scanned');
    assert.equal(byRule[SCAN_ENTRY.unavailable].title, 'Scan unavailable');
    assert.equal(byRule[SCAN_ENTRY.privateLocation].scan.state, 'not-scanned');
    assert.equal(byRule[SCAN_ENTRY.unavailable].scan.state, 'unavailable');
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_entries')[0].n, 0, 'findings, not records');
});

test('A28 [4]: started through an exec session, in a relaxed agent, nested, on the normal list or while learning, the same entries are recorded and raise no finding', async (t) => {
    const privateScript = fileEntry('private data script');
    const entries = new Map();
    const w = await rig(t, { entries });
    await announce(w);
    const variants = [
        ['exec', programOf({ pid: 11, origin: 'exec' }), strictState({ origin: 'exec' })],
        ['relaxed', programOf({ pid: 12 }), strictState({ mode: 'relaxed' })],
        ['nested', programOf({ pid: 13, nested: true }), strictState({ nested: true })],
        ['known', programOf({ pid: 14 }), strictState({ known: { exact: () => true, byExe: () => true, byName: () => [] } })],
        ['learning', programOf({ pid: 15 }), strictState({ learningUntil: w.clock.now() + 3600_000 })],
    ];
    for (const [name, program, state] of variants) {
        const fixed = { ...program, script: { ...program.script, fingerprint: undefined } };
        delete fixed.script.fingerprint;
        const scripted = { ...fixed, script: { status: 'found', path: `/root/${name}.sh`, location: 'private-home', fingerprint: { sha256: sha256Of(name), bytes: 5 } } };
        entries.set(keyOf(ID(program.pid), 'script'), { ...privateScript, sha256: sha256Of(name), refusal: { status: 403, code: 'restricted_location' } });
        ask(w, scripted, 'script', { state });
    }
    await w.drain();
    assert.deepEqual(w.findings().map((finding) => finding.rule), [], 'no finding for any of them');
    const recorded = w.rows('SELECT kind, count(*) AS n FROM scan_entries GROUP BY kind');
    assert.deepEqual(recorded.map((row) => [row.kind, row.n]), [[SCAN_ENTRY.privateLocation, variants.length]]);
});

test('A28 [4]: with private-home scanning enabled for the agent the Router hands the script over and it is scanned', async (t) => {
    const file = markerFile('# in the private home\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(21), 'script'), file]]) });
    ask(w, programOf({ pid: 21, bytes: file.size, sha256: file.sha256, scriptPath: '/root/private.sh', location: 'private-home' }), 'script');
    await w.drain();
    assert.equal(w.findings({ rule: 'R8' }).length, 1);
    assert.equal(w.findings({ rule: SCAN_ENTRY.privateLocation }).length, 0);
});

test('A30 [4]: 120 new files at once are all queued, scanned one at a time, and a clean file never stays in scratch', async (t) => {
    const entries = new Map();
    const w = await rig(t, { entries });
    await announce(w);
    for (let i = 0; i < 120; i += 1) {
        const file = fileEntry(`distinct file ${i}`);
        entries.set(keyOf(ID(1000 + i), 'exe'), file);
        const outcome = ask(w, programOf({ pid: 1000 + i, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: `/opt/t${i}` }), 'exe');
        assert.equal(outcome.queued, true);
    }
    assert.equal(w.scans.health().queued, 120);
    let peak = 0;
    const originalScan = w.yara.scanFile;
    w.yara.scanFile = async (target) => { peak = Math.max(peak, (await scratchList(w)).length); return originalScan(target); };
    assert.equal(await w.drain(500), 120);
    assert.equal(peak, 1, 'one file in scratch at a time');
    assert.equal(w.server.maxOpen, 1, 'one hand-over at a time');
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 120);
    assert.deepEqual(await scratchList(w), []);
    assert.equal(w.findings().length, 0);
});

test('A30 [4]: evidence full of copies tied to open findings: the new file is scanned, the finding says "evidence not kept: storage full", the High health finding is raised once, findings are still written', async (t) => {
    const w = await rig(t, { evidenceLimitBytes: 400 });
    const files = [];
    for (let i = 0; i < 4; i += 1) {
        const file = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#${String(i).repeat(40)}`.padEnd(200, '.'));
        files.push(file);
        w.server.entries.set(keyOf(ID(2000 + i), 'script'), file);
    }
    // 200-byte files, limit 400: the first two fit and are protected by their open R8 findings.
    for (let i = 0; i < 4; i += 1) ask(w, programOf({ pid: 2000 + i, bytes: files[i].size, sha256: files[i].sha256, scriptPath: `/tmp/p${i}.sh` }), 'script');
    await w.drain();
    const r8 = w.findings({ rule: 'R8' });
    assert.equal(r8.length, 4, 'a finding for every match, whatever the storage says');
    const states = r8.map((finding) => finding.scan.evidence.state).sort();
    assert.deepEqual(states, ['storage-full', 'storage-full', 'stored', 'stored']);
    const refused = r8.find((finding) => finding.scan.evidence.state === 'storage-full');
    assert.equal(refused.scan.evidence.note, 'evidence not kept: storage full');
    assert.equal(refused.severity, 'high');
    const health = w.findings({ rule: 'monitor-storage-nearly-full' });
    assert.equal(health.length, 1);
    assert.equal(health[0].agent, SELF);
    assert.equal(health[0].severity, 'high');
    assert.equal(health[0].count, 1, 'raised on the transition, not once per refused file');
    assert.equal(w.scans.health().evidence.state, 'full');
    assert.equal(w.scans.evidence.usage().count, 2);
    assert.deepEqual(await scratchList(w), []);

    // An administrator deletes one copy: room again, and the next match is kept; the state returns to ok.
    const keptSha = files.find((file) => w.scans.evidence.has(file.sha256)).sha256;
    const deleted = await w.core.dispatch({ op: 'security_monitor_evidence_delete', args: { sha256: keptSha }, actor: admin });
    assert.deepEqual(deleted, { deleted: [keptSha] });
    const late = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#late`.padEnd(200, ','));
    w.server.entries.set(keyOf(ID(2100), 'script'), late);
    ask(w, programOf({ pid: 2100, bytes: late.size, sha256: late.sha256, scriptPath: '/tmp/late.sh' }), 'script');
    await w.drain();
    assert.equal(w.scans.evidence.has(late.sha256), true);
    assert.equal(w.scans.health().evidence.state, 'ok');

    // A new crossing is a new occurrence of the health finding: dismissed, it is open again (and the state is kept in meta, so
    // a restart that finds the storage full is not a crossing).
    const [crossing] = w.findings({ rule: 'monitor-storage-nearly-full' });
    assert.equal(w.core.store.getMeta('scannerEvidenceFull'), false);
    w.core.store.setFindingStatus(crossing.id, 'dismissed');
    w.clock.advance(60_000);
    const more = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#more`.padEnd(200, ';'));
    w.server.entries.set(keyOf(ID(2200), 'script'), more);
    ask(w, programOf({ pid: 2200, bytes: more.size, sha256: more.sha256, scriptPath: '/tmp/more.sh' }), 'script');
    await w.drain();
    assert.equal(w.scans.health().evidence.state, 'full');
    assert.equal(w.core.store.getMeta('scannerEvidenceFull'), true, 'kept across a restart');
    const [again] = w.findings({ rule: 'monitor-storage-nearly-full' });
    assert.deepEqual([again.id, again.status, again.count, again.event === crossing.event], [crossing.id, 'open', 2, false]);
    // Refused again while it is still full: no new crossing, so a dismissed finding stays dismissed.
    w.core.store.setFindingStatus(crossing.id, 'dismissed');
    const next = fileEntry(`#!/bin/sh\necho ${MARKER_STRING}\n#next`.padEnd(200, ':'));
    w.server.entries.set(keyOf(ID(2300), 'script'), next);
    ask(w, programOf({ pid: 2300, bytes: next.size, sha256: next.sha256, scriptPath: '/tmp/next.sh' }), 'script');
    await w.drain();
    assert.deepEqual([w.core.store.getFinding(crossing.id).status, w.core.store.getFinding(crossing.id).count], ['dismissed', 2]);
});

test('a result is cached by fingerprint and rule-set version: the second program with the same file is not fetched, and still gets its R8 finding', async (t) => {
    const file = markerFile('# one file, two programs\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(41), 'script'), file], [keyOf(ID(42), 'script'), file]]) });
    ask(w, programOf({ pid: 41, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/one.sh' }), 'script');
    await w.drain();
    assert.equal(w.server.requests.length, 1);
    // Another program (another executable) running the same script: a cache hit, no hand-over, its own finding.
    const outcome = ask(w, programOf({ pid: 42, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/two.sh', exePath: '/opt/other-shell' }), 'script');
    assert.deepEqual([outcome.queued, outcome.reason], [false, 'cached']);
    assert.deepEqual(outcome.events.map((event) => [event.rule, event.created]), [['R8', true]], 'the new finding comes back for the processor to announce after its commit');
    assert.equal(w.server.requests.length, 1, 'no second hand-over');
    assert.equal(w.findings({ rule: 'R8' }).length, 2, 'one finding per program');
    assert.equal(w.scans.evidence.linkedFindings(file.sha256).length, 2, 'both findings point at the one copy');
    // The same program again (same key) is the same finding with a higher count.
    ask(w, programOf({ pid: 46, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/one.sh' }), 'script');
    assert.deepEqual(w.findings({ rule: 'R8' }).map((finding) => finding.count).sort(), [1, 2]);
    // A clean cached result raises nothing.
    const clean = fileEntry('a clean file');
    w.server.entries.set(keyOf(ID(43), 'exe'), clean);
    ask(w, programOf({ pid: 43, which: 'exe', bytes: clean.size, sha256: clean.sha256 }), 'exe');
    await w.drain();
    assert.deepEqual(ask(w, programOf({ pid: 44, which: 'exe', bytes: clean.size, sha256: clean.sha256 }), 'exe'), { queued: false, reason: 'cached' });
    assert.equal(w.findings({ rule: 'R8' }).length, 2);
});

test('the same file requested twice while it waits is one hand-over, and every requester gets its result', async (t) => {
    const file = markerFile('# requested twice\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(51), 'script'), file], [keyOf(ID(52), 'script'), file]]) });
    await announce(w);
    ask(w, programOf({ pid: 51, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/a.sh' }), 'script');
    const joined = ask(w, programOf({ pid: 52, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/b.sh' }), 'script');
    assert.equal(joined.joined, true);
    assert.equal(w.scans.health().queued, 1);
    await w.drain();
    assert.equal(w.server.requests.length, 1);
    assert.deepEqual(w.findings({ rule: 'R8' }).map((finding) => finding.count), [2], 'both requesters were served');
});

test('when yr or the rules are absent the scanner is "unavailable" in health, scans and fetches nothing, and raises nothing', async (t) => {
    const file = markerFile();
    const w = await rig(t, { entries: new Map([[keyOf(ID(61), 'script'), file]]), yaraOptions: { available: false, reason: 'The scanner is not installed (/usr/local/bin/yr).' } });
    assert.equal(w.scans.health().state, 'unknown');
    // Asked before the scanner has said anything: queued.
    assert.equal(ask(w, programOf({ pid: 61, bytes: file.size, sha256: file.sha256 }), 'script').queued, true);
    for (let i = 0; i < 5; i += 1) assert.equal(await w.worker.once(), false, 'it neither crashes nor takes a job');
    const state = w.scans.health();
    assert.equal(state.state, 'unavailable');
    assert.match(state.reason, /not installed/);
    assert.equal(state.queued, 1, 'the job waits');
    // Asked after it has said so: ignored, no entry, no finding.
    assert.deepEqual(ask(w, programOf({ pid: 62, bytes: file.size, sha256: file.sha256 }), 'script'), { queued: false, reason: 'scanner_unavailable' });
    assert.equal(w.server.requests.length, 0);
    assert.equal(w.yara.state.scans.length, 0);
    assert.deepEqual(w.findings(), []);
    // The image gains the scanner: the waiting job is scanned.
    w.yara.state.available = true;
    assert.equal(await w.worker.once(), true);
    assert.equal(w.findings({ rule: 'R8' }).length, 1);
    assert.equal(w.scans.health().state, 'ok');
});

test('a scanner that stops reporting is "not-running"', async (t) => {
    const w = await rig(t);
    await announce(w);
    assert.equal(w.scans.health(w.clock.now()).state, 'ok');
    w.clock.advance(31_000);
    const state = w.scans.health(w.clock.now());
    assert.equal(state.state, 'not-running');
    assert.match(state.reason, /30 seconds/);
});

test('a new rule-set version re-scans the copies held: a rule that now matches a kept file raises R8 for it', async (t) => {
    const file = fileEntry('a file that only the new rules know about: NEWRULE_TOKEN');
    const w = await rig(t, { entries: new Map([[keyOf(ID(71), 'exe'), file]]) });
    const r2 = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k71', severity: 'high', title: 'tmp', at: w.clock.now() });
    ask(w, programOf({ pid: 71, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: '/tmp/known-by-newer-rules' }), 'exe', { findingIds: [r2.id] });
    await w.drain();
    assert.equal(w.findings({ rule: 'R8' }).length, 0);
    assert.equal(w.scans.evidence.get(file.sha256).rulesVersion, 'forge-test:aaaa');
    // The image is replaced: new rules, new version. The next call reports it and the copy is scanned in place.
    w.yara.state.ruleSetVersion = 'forge-test:bbbb';
    w.yara.state.markers.push('NEWRULE_TOKEN');
    w.clock.advance(1000);
    assert.equal(await w.drain(), 1, 'one re-scan job');
    const [finding] = w.findings({ rule: 'R8' });
    assert.ok(finding, 'R8 for the copy held');
    assert.equal(finding.agent, AGENT);
    assert.equal(finding.severity, 'high');
    assert.equal(finding.facts.sha256, file.sha256);
    assert.deepEqual([finding.owner.kind, finding.owner.agent, finding.owner.container], ['agent', AGENT, 'c1'], 'the re-scan finding keeps the owner of the program');
    assert.equal(w.scans.evidence.get(file.sha256).rulesVersion, 'forge-test:bbbb');
    assert.equal(w.server.requests.length, 1, 'the Router was not asked again');
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 2, 'both versions are cached');
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256).sort(), [Number(r2.id), Number(finding.id)].sort());
});

test('429 is "retry later", never a finding; the same file is fetched when the slots are free', async (t) => {
    const file = markerFile('# busy router\n');
    const key = keyOf(ID(81), 'script');
    const w = await rig(t, { entries: new Map([[key, { ...file, refusal: { status: 429, code: 'too_many_files' } }]]) });
    ask(w, programOf({ pid: 81, bytes: file.size, sha256: file.sha256 }), 'script');
    assert.equal(await w.worker.once(), true);
    assert.equal(await w.worker.once(), false, 'not due yet');
    assert.deepEqual(w.findings(), []);
    assert.equal(w.scans.health().queued, 1, 'the job is back in the queue');
    w.server.entries.set(key, file);
    w.clock.advance(5000);
    assert.equal(await w.worker.once(), true);
    assert.equal(w.findings({ rule: 'R8' }).length, 1);
    assert.equal(w.findings().length, 1);
});

test('a job that stays 429 for ten minutes is dropped without a finding', async (t) => {
    const file = markerFile('# always busy\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(82), 'script'), { ...file, refusal: { status: 429, code: 'too_many_files' } }]]) });
    ask(w, programOf({ pid: 82, bytes: file.size, sha256: file.sha256 }), 'script');
    for (let i = 0; i < 20; i += 1) { await w.drain(3); w.clock.advance(60_000); }
    assert.equal(w.scans.health().queued, 0);
    assert.equal(w.scans.stats.dropped, 1);
    assert.deepEqual(w.findings(), []);
});

test('a reader that keeps failing (503) is retried, then shown as "could not be scanned"; a program that went away is "scan unavailable"; monitoring switched off is silent', async (t) => {
    const file = fileEntry('some file');
    const entries = new Map([
        [keyOf(ID(91), 'script'), { ...file, refusal: { status: 503, code: 'reader_unavailable' } }],
        [keyOf(ID(92), 'script'), { ...file, refusal: { status: 404, code: 'unknown_program' } }],
        [keyOf(ID(93), 'script'), { ...file, refusal: { status: 409, code: 'monitoring_off' } }],
    ]);
    const w = await rig(t, { entries });
    await announce(w);
    for (const pid of [91, 92, 93]) ask(w, programOf({ pid, bytes: file.size, sha256: sha256Of(`s${pid}`), scriptPath: `/tmp/s${pid}.sh` }), 'script');
    for (let i = 0; i < 12; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    const rules = w.findings().map((finding) => finding.rule).sort();
    assert.deepEqual(rules, [SCAN_ENTRY.refused, SCAN_ENTRY.unavailable].sort());
    assert.equal(w.scans.health().queued, 0);
    assert.equal(w.server.requests.filter((request) => JSON.parse(request.body).id.pid === 91).length, 3, 'three attempts');
});

test('a digest mismatch from the Router is "scan unavailable" and nothing is scanned or kept', async (t) => {
    const file = markerFile('# the router holds other bytes\n');
    const other = fileEntry('other bytes entirely');
    const w = await rig(t, { entries: new Map([[keyOf(ID(95), 'script'), { ...other, sha256: file.sha256 }]]) });
    ask(w, programOf({ pid: 95, bytes: file.size, sha256: file.sha256 }), 'script');
    await w.drain();
    for (let i = 0; i < 4; i += 1) { w.clock.advance(60_000); await w.drain(); }
    assert.deepEqual(w.findings().map((finding) => finding.rule), [SCAN_ENTRY.unavailable]);
    assert.equal(w.yara.state.scans.length, 0, 'bytes that failed verification are never scanned');
    assert.deepEqual(await scratchList(w), []);
});

test('the scanner failing is "could not be scanned" and the scratch file is removed', async (t) => {
    const file = markerFile('# the scanner will fail on this\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(96), 'script'), file]]), yaraOptions: { fail: 'timeout' } });
    ask(w, programOf({ pid: 96, bytes: file.size, sha256: file.sha256 }), 'script');
    await w.drain();
    assert.deepEqual(w.findings().map((finding) => finding.rule), [SCAN_ENTRY.refused]);
    assert.deepEqual(await scratchList(w), []);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 0, 'a failed scan is not a result');
});

test('an exception for R8 on the agent keeps the match out of the findings; the scan result is still attached to the findings already there', async (t) => {
    const file = markerFile('# excepted\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(97), 'script'), file]]) });
    const r2 = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k97', severity: 'medium', title: 'tmp', at: w.clock.now() });
    ask(w, programOf({ pid: 97, bytes: file.size, sha256: file.sha256 }), 'script', { ctx: ctxOf({ exceptions: new Set(['R8']) }), findingIds: [r2.id] });
    await w.drain();
    assert.equal(w.findings({ rule: 'R8' }).length, 0);
    assert.equal(w.store.getFinding(r2.id).scan.state, 'matched');
});

test('a job the scanner took and never reported comes back; a late report of the lost lease is refused', async (t) => {
    const file = markerFile('# lost lease\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(98), 'script'), file]]) });
    ask(w, programOf({ pid: 98, bytes: file.size, sha256: file.sha256 }), 'script');
    const hello = { worker: 'w1', available: true, ruleSetVersion: 'forge-test:aaaa' };
    const first = w.scans.next(hello);
    assert.ok(first.job);
    assert.equal(w.scans.next(hello).job, null, 'not due: the lost job waits its backoff');
    w.clock.advance(60_000);
    const again = w.scans.next(hello);
    assert.equal(again.job.jobId, first.job.jobId);
    assert.deepEqual(await w.scans.report({ jobId: 'nope', outcome: 'scanned', matches: [] }), { state: 'unknown_job' });
});

test('retention: copies older than 90 days go, and so do clean cached results older than 30 days', async (t) => {
    const file = markerFile('# old evidence\n');
    const clean = fileEntry('an old clean file');
    const w = await rig(t, { entries: new Map([[keyOf(ID(99), 'script'), file], [keyOf(ID(100), 'exe'), clean]]) });
    ask(w, programOf({ pid: 99, bytes: file.size, sha256: file.sha256 }), 'script');
    ask(w, programOf({ pid: 100, which: 'exe', bytes: clean.size, sha256: clean.sha256 }), 'exe');
    await w.drain();
    const [finding] = w.findings({ rule: 'R8' });
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 2);
    w.clock.advance(31 * MS_DAY);
    await w.scans.maintain(w.clock.now());
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM scan_results')[0].n, 1, 'the clean result expired, the match is kept');
    assert.equal(w.scans.evidence.has(file.sha256), true);
    w.clock.advance(60 * MS_DAY);
    const result = await w.scans.maintain(w.clock.now());
    assert.equal(result.expired, 1);
    assert.equal(w.scans.evidence.has(file.sha256), false);
    assert.equal(w.store.getFinding(finding.id).scan.evidence.state, 'expired');
});

test('the evidence delete tool: an administrator only, by fingerprint or finding, audited, and the finding learns of it', async (t) => {
    const file = markerFile('# to be deleted\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(101), 'script'), file]]) });
    ask(w, programOf({ pid: 101, bytes: file.size, sha256: file.sha256 }), 'script');
    await w.drain();
    const [finding] = w.findings({ rule: 'R8' });
    const call = (args, actor = admin) => w.core.dispatch({ op: 'security_monitor_evidence_delete', args, actor });
    await assert.rejects(() => call({ sha256: file.sha256 }, null), (error) => error.code === 'access_denied');
    await assert.rejects(() => call({ sha256: file.sha256 }, { kind: 'internal', name: 'scanner' }), (error) => error.code === 'access_denied');
    await assert.rejects(() => call({}), (error) => error.code === 'bad_request');
    await assert.rejects(() => call({ sha256: file.sha256, findingId: finding.id }), (error) => error.code === 'bad_request');
    await assert.rejects(() => call({ sha256: '../../etc/passwd' }), (error) => error.code === 'bad_request');
    await assert.rejects(() => call({ sha256: 'f'.repeat(64) }), (error) => error.code === 'not_found');
    assert.equal(w.scans.evidence.has(file.sha256), true, 'nothing was deleted by the refusals');
    assert.deepEqual(await call({ findingId: finding.id }), { deleted: [file.sha256] });
    await assert.rejects(fs.access(path.join(evidenceDirectory(w.dir), file.sha256)));
    assert.equal(w.store.getFinding(finding.id).scan.evidence.state, 'deleted');
    const audit = w.store.listAudit({ action: 'evidence.delete' });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor.name, 'ana');
});

test('internal scanner ops refuse an administrator and any other internal actor name is accepted only as `internal`', async (t) => {
    const w = await rig(t);
    await assert.rejects(() => w.core.dispatch({ op: 'scanner_next', args: {}, actor: admin }), (error) => error.code === 'access_denied');
    await assert.rejects(() => w.core.dispatch({ op: 'scanner_next', args: {}, actor: null }), (error) => error.code === 'access_denied');
    const answer = await w.core.dispatch({ op: 'scanner_next', args: { worker: 'x', available: false, reason: 'no yr' }, actor: { kind: 'internal', name: 'scanner' } });
    assert.deepEqual(answer, { job: null });
    await assert.rejects(() => w.core.dispatch({ op: 'scanner_report', args: {}, actor: { kind: 'internal', name: 'scanner' } }), (error) => error.code === 'bad_request');
});

test('the worker takes no larger file than the limit of its kind, whatever the job says', async (t) => {
    const big = patternEntry(17 * 1024 * 1024, { seed: 3 });
    const w = await rig(t, { entries: new Map([[keyOf(ID(110), 'script'), big]]) });
    const report = await w.worker.runFetch({ jobId: 'j', kind: 'fetch', sha256: big.sha256, which: 'script', ids: [ID(110)], maxBytes: 10 * 1024 * 1024 * 1024 }, { ruleSetVersion: 'v' });
    assert.equal(report.outcome, 'fetch_failed');
    assert.equal(report.fetch.outcome, 'too_large');
    assert.equal(report.fetch.kind, 'refused');
    assert.deepEqual(await scratchList(w), []);
});

test('server/scanner.mjs as a process: with no yr and no rules it reports "unavailable" to the core, polls slowly, stays alive and scans nothing', async (t) => {
    const { spawn } = await import('node:child_process');
    const { existsSync } = await import('node:fs');
    const scannerPresent = existsSync('/usr/local/bin/yr');
    const dir = await tempDir(t, 'sm-proc-');
    const socketPath = path.join(dir, 'c.sock');
    let calls = 0;
    const counted = { ...scannerOps, scanner_next: (args, ctx) => { calls += 1; return scannerOps.scanner_next(args, ctx); } };
    const env = { ...process.env, SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: SELF };
    const core = await startCore({ env, startStream: false, timers: false, migrations: SCANNER_MIGRATIONS, extraOps: counted, socketPath, secret: SECRET });
    t.after(() => core.stop());
    const scans = scansFor(core.store, { env, root: dir, self: SELF });
    const child = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server', 'scanner.mjs')], {
        env: { ...env, SECURITY_MONITOR_IPC_SOCKET: socketPath, SECURITY_MONITOR_IPC_SECRET: SECRET, PLOINKY_INTERNAL_ROUTER_URL: 'http://127.0.0.1:9' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let exited = null;
    child.once('exit', (code) => { exited = code; });
    t.after(() => child.kill());
    const end = Date.now() + 5000;
    while (Date.now() < end && scans.health().state === 'unknown') await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const state = scans.health();
    assert.equal(exited, null, `the scanner process is still running (stderr: ${stderr.slice(0, 300)})`);
    assert.equal(state.state, scannerPresent ? 'ok' : 'unavailable');
    if (!scannerPresent) assert.match(state.reason, /not installed/);
    assert.ok(calls >= 1 && calls <= 6, `${calls} polls in about 2.5 seconds: it waits between calls`);
    assert.equal(state.stats.scanned, 0);
    assert.deepEqual(await fs.readdir(scratchDirectory(dir)), [], 'the scratch area exists and is empty');
    assert.equal(stderr, '', 'nothing to complain about');
});

test('failures of the request, the credentials or this host say nothing about the file: no finding and no scan entry, only a gap record with the reason and the last code in the health of the scanner', async (t) => {
    const file = fileEntry('some file');
    const entries = new Map([
        [keyOf(ID(120), 'script'), { ...file, refusal: { status: 403, code: 'caller_required' } }],
        [keyOf(ID(121), 'script'), { ...file, refusal: { status: 401, shape: 'ok-error', code: 'access_denied' } }],
    ]);
    const w = await rig(t, { entries });
    await announce(w);
    for (const pid of [120, 121]) ask(w, programOf({ pid, bytes: file.size, sha256: sha256Of(`auth${pid}`), scriptPath: `/tmp/auth${pid}.sh` }), 'script');
    for (let i = 0; i < 10; i += 1) { await w.drain(5); w.clock.advance(30_000); }
    assert.deepEqual(w.findings(), [], 'a Router that refuses this agent is not a Medium finding for every strict program');
    // Changed with the follow-up of fix batch 1: the programs that were dropped are no longer only counted; each has a record
    // of the gap (`scan-unavailable`, detail `fetch-error`), and nothing else is recorded.
    assert.deepEqual(w.rows('SELECT kind, detail, count FROM scan_entries').map((row) => [row.kind, row.detail, Number(row.count)]), [[SCAN_ENTRY.unavailable, 'fetch-error', 1], [SCAN_ENTRY.unavailable, 'fetch-error', 1]]);
    const state = w.scans.health(w.clock.now());
    assert.equal(state.lastFetchError.outcome, 'request_failed');
    assert.equal(state.stats.dropped, 2);
    assert.equal(state.queued, 0);
    assert.equal(w.server.requests.filter((request) => JSON.parse(request.body).id.pid === 120).length, 3, 'three attempts, then dropped');
});

test('a Router that is changing its routing generation or is not ready is "later", never a finding', async (t) => {
    const file = fileEntry('some file');
    const w = await rig(t, { entries: new Map([[keyOf(ID(130), 'script'), { ...file, refusal: { status: 503, code: 'edge_generation_changed' } }]]) });
    ask(w, programOf({ pid: 130, bytes: file.size, sha256: file.sha256 }), 'script');
    for (let i = 0; i < 6; i += 1) { await w.drain(3); w.clock.advance(10_000); }
    assert.deepEqual(w.findings(), []);
    assert.equal(w.scans.health().queued, 1, 'still waiting');
});

test('plan 4.3 "Which files become evidence": a finding raised after a clean scan gets a copy by a second hand-over, written once and linked', async (t) => {
    const file = fileEntry(Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(4000, 6)]));
    const w = await rig(t, { entries: new Map([[keyOf(ID(140), 'exe'), file]]) });
    const program = programOf({ pid: 140, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: '/opt/long-runner' });
    ask(w, program, 'exe');
    await w.drain();
    assert.equal(w.scans.evidence.has(file.sha256), false, 'clean and untied: deleted at once');
    assert.equal(w.server.requests.length, 1);
    // Five minutes later the program is found to have used a core: a High R6 finding, and the processor asks again.
    const r6 = w.store.upsertFinding({ agent: AGENT, rule: 'R6', key: 'k140', severity: 'high', title: 'cpu', at: w.clock.now() });
    const outcome = ask(w, program, 'exe', { findingIds: [r6.id] });
    assert.deepEqual([outcome.queued, outcome.copy], [true, true]);
    assert.equal(w.findings({ rule: 'R6' })[0].scan.state, 'clean', 'the finding hears the result at once');
    assert.equal(await w.drain(), 1);
    assert.equal(w.server.requests.length, 2, 'the file was handed over again for the copy');
    assert.equal(w.scans.evidence.has(file.sha256), true);
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256), [Number(r6.id)]);
    assert.equal(w.store.getFinding(r6.id).scan.evidence.state, 'stored');
    assert.equal(sha256Of(await fs.readFile(path.join(evidenceDirectory(w.dir), file.sha256))), file.sha256);
    assert.deepEqual(await scratchList(w), []);
    // And asking again for the same finding costs nothing.
    assert.deepEqual(ask(w, program, 'exe', { findingIds: [r6.id] }), { queued: false, reason: 'tied' });
    assert.equal(w.server.requests.length, 2);
});

test('A34 [4]: a YARA-matched file tied to another open finding still applies cached match on repeat execution', async (t) => {
    const file = markerFile('# repeat match while tied to another finding\n');
    const prog1 = programOf({ pid: 175, bytes: file.size, sha256: file.sha256, scriptPath: '/code/tools/slow-marker.sh', location: 'code' });
    const prog2 = programOf({ pid: 176, bytes: file.size, sha256: file.sha256, scriptPath: '/code/tools/slow-marker.sh', location: 'code' });
    const w = await rig(t, { entries: new Map([[keyOf(ID(175), 'script'), file], [keyOf(ID(176), 'script'), file]]) });
    const other = w.store.upsertFinding({ agent: AGENT, rule: 'code-script-low', key: 'k175', severity: 'low', title: 'code script', at: w.clock.now() });
    const first = ask(w, prog1, 'script', { findingIds: [other.id] });
    assert.equal(first.queued, true);
    assert.equal(await w.drain(), 1);
    assert.equal(w.scans.evidence.has(file.sha256), true);
    assert.ok(w.scans.evidence.linkedFindings(file.sha256).includes(Number(other.id)));
    assert.deepEqual(w.findings({ rule: 'R8' }).map((finding) => finding.count), [1]);

    w.clock.advance(5_000);
    const secondAt = w.clock.now();
    const second = ask(w, prog2, 'script', { findingIds: [other.id] });
    assert.deepEqual({ queued: second.queued, reason: second.reason }, { queued: false, reason: 'cached' });
    const rows = w.findings({ rule: 'R8' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 2);
    assert.equal(rows[0].lastAt, secondAt);
    assert.equal(w.server.requests.length, 1);
});

test('a second finding raised for a program whose clean file is already kept is linked at once, without another hand-over', async (t) => {
    const file = fileEntry(Buffer.alloc(3000, 8));
    const w = await rig(t, { entries: new Map([[keyOf(ID(150), 'exe'), file]]) });
    const program = programOf({ pid: 150, which: 'exe', bytes: file.size, sha256: file.sha256, exePath: '/tmp/x150' });
    const r2 = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k150', severity: 'high', title: 'tmp', at: w.clock.now() });
    ask(w, program, 'exe', { findingIds: [r2.id] });
    await w.drain();
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256), [Number(r2.id)]);
    const rewrites = w.store.upsertFinding({ agent: AGENT, rule: 'arguments-rewritten', key: 'k150', severity: 'medium', title: 'args', at: w.clock.now() });
    assert.deepEqual(ask(w, program, 'exe', { findingIds: [r2.id, rewrites.id] }), { queued: false, reason: 'cached' });
    assert.deepEqual(w.scans.evidence.linkedFindings(file.sha256), [Number(r2.id), Number(rewrites.id)].sort((a, b) => a - b));
    assert.equal(w.server.requests.length, 1);
    // The first finding is dealt with; the second still protects the copy.
    w.store.setFindingStatus(r2.id, 'dismissed');
    assert.equal(w.scans.evidence.usage().protectedBytes, file.size);
    w.store.setFindingStatus(rewrites.id, 'dismissed');
    assert.equal(w.scans.evidence.usage().protectedBytes, 0);
});

test('a cached match for a new program whose copy is gone: the copy is fetched again once and linked to the new R8 finding, which is not raised a second time', async (t) => {
    const file = markerFile('# the copy was deleted\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(160), 'script'), file], [keyOf(ID(161), 'script'), file]]) });
    ask(w, programOf({ pid: 160, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/a.sh' }), 'script');
    await w.drain();
    assert.deepEqual(await w.scans.removeEvidence({ sha256: file.sha256 }), [file.sha256]);
    assert.equal(w.scans.evidence.has(file.sha256), false);
    const outcome = ask(w, programOf({ pid: 161, bytes: file.size, sha256: file.sha256, scriptPath: '/tmp/b.sh', exePath: '/opt/other' }), 'script');
    assert.equal(outcome.queued, true);
    assert.equal(outcome.copy, true);
    const during = w.findings({ rule: 'R8' }).map((finding) => [finding.program.script.path, finding.count, finding.scan.evidence.state]).sort();
    assert.deepEqual(during, [['/tmp/a.sh', 1, 'deleted'], ['/tmp/b.sh', 1, 'not-kept']]);
    await w.drain();
    const after = w.findings({ rule: 'R8' });
    assert.deepEqual(after.map((finding) => finding.count), [1, 1], 'R8 is raised once per program');
    assert.deepEqual(after.map((finding) => finding.scan.evidence.state).sort(), ['deleted', 'stored']);
    assert.equal(w.scans.evidence.has(file.sha256), true);
    assert.equal(w.scans.evidence.linkedFindings(file.sha256).length, 1);
});

test('findings raised when a report arrives are announced through onFindings, like the processor\'s own', async (t) => {
    const announced = [];
    const file = markerFile('# announced\n');
    const w = await rig(t, { entries: new Map([[keyOf(ID(170), 'script'), file]]), onFindings: (events) => announced.push(...events) });
    const outcome = ask(w, programOf({ pid: 170, bytes: file.size, sha256: file.sha256 }), 'script');
    assert.equal(outcome.events, undefined, 'nothing raised yet');
    await w.drain();
    assert.deepEqual(announced.map((event) => [event.agent, event.rule, event.created, event.raised]), [[AGENT, 'R8', true, false]]);
    assert.equal(announced[0].id, w.findings({ rule: 'R8' })[0].id);
});
