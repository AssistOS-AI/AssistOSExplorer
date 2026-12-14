// Review fix batch 1, CORE detection findings (B1, B2, B3, M1, I1, I3, I4, P2). Each test is the reviewer's reproduction
// (scratchpad repro/*.mjs) with the real rules and baseline, as an assertion of the required outcome.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import * as baseline from '../lib/baseline.mjs';
import { HEALTH_RULES, STOP_GRACE_MS, createProcessor } from '../lib/processor.mjs';
import * as rules from '../lib/rules.mjs';
import { LIMITS, MS_HOUR } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/explorer';
const LEARNING_OVER = 25 * MS_HOUR;

async function rig(t, { limits, settleMs } = {}) {
    const directory = await tempDir(t, 'sm-fixcore-');
    const clock = createClock();
    const file = path.join(directory, 'm.sqlite');
    const store = openStore({ path: file, now: clock.now, ...(limits ? { limits } : {}) });
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const make = () => createProcessor({ store, rules, baseline, self: SELF, now: clock.now, ...(limits ? { limits } : {}), ...(settleMs ? { settleMs } : {}) });
    const stream = createStream({ at: clock.now() });
    const w = { store, stream, clock, file, processor: make() };
    w.restart = () => { w.processor = make(); return w.processor; };
    w.feed = (records) => { w.processor.processBatch(asItems(records)); clock.set(Math.max(clock.now(), stream.at)); };
    w.later = (ms) => { stream.advance(ms); clock.set(stream.at); };
    w.rules = (filter = {}) => store.listFindings({ limit: 500, ...filter }).map((finding) => `${finding.rule}/${finding.severity}`).sort();
    return w;
}

// The Router's `changed` record carries `publicProgram(prog)` without fingerprints (Ploinky programState.mjs:159, deepCheck.mjs:73).
function routerShape(prog, exe = {}, extra = {}) {
    const { fingerprint: _exeFingerprint, ...exeRest } = prog.exe;
    const script = { ...prog.script };
    delete script.fingerprint;
    return { ...prog, ...extra, exe: { ...exeRest, ...exe }, script: extra.script ?? script };
}

// ----- B1 -----

test('B1: a same-generation changed executable record (deleted, Router shape) raises R1 and keeps the fingerprint of the same file', async (t) => {
    const w = await rig(t);
    const prog = program(30, { name: 'implant', exe: '/opt/data/implant' });
    w.feed([w.stream.firstHello(), w.stream.started(prog), w.stream.fingerprint(prog, 'exe', 'c'.repeat(64))]);
    assert.deepEqual(w.rules({ rule: 'R1' }), []);
    w.later(5000);
    w.feed([w.stream.changed(routerShape(prog, { deleted: true }), 'executable')]);
    const [r1] = w.store.listFindings({ rule: 'R1' });
    assert.ok(r1, `R1 after the deletion; findings: ${JSON.stringify(w.rules())}`);
    assert.equal(r1.severity, 'high');
    assert.equal(r1.program.exe.deleted, true);
    assert.equal(r1.program.exe.fingerprint?.sha256, 'c'.repeat(64), 'the deleted file is the file that was fingerprinted');
});

test('B1: a path change within the generation re-runs the record rules on the new path; the executable keeps its fingerprint', async (t) => {
    const w = await rig(t);
    const prog = program(31, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.firstHello(), w.stream.started(prog), w.stream.fingerprint(prog, 'exe', 'd'.repeat(64))]);
    w.later(5000);
    w.feed([w.stream.changed(routerShape(prog, { path: '/tmp/tool' }), 'executable')]);
    const [r2] = w.store.listFindings({ rule: 'R2' });
    assert.ok(r2, `R2 for the moved executable; findings: ${JSON.stringify(w.rules())}`);
    assert.equal(r2.severity, 'high');
    assert.equal(r2.program.exe.path, '/tmp/tool');
    // Within a generation the Router keeps the executable's fingerprint (deepCheck.mjs checkExecutable never clears it): the
    // moved file is the same file. A mount change sends a new fingerprint record, which replaces it.
    assert.equal(r2.program.exe.fingerprint?.sha256, 'd'.repeat(64));
});

test('B1: the memory flag published by a same-generation changed executable record raises memory-executable', async (t) => {
    const w = await rig(t);
    const prog = program(32, { name: 'svc', exe: '/opt/app/svc' });
    w.feed([w.stream.firstHello(), w.stream.started(prog), w.stream.fingerprint(prog, 'exe', 'e'.repeat(64))]);
    w.later(5000);
    w.feed([w.stream.changed(routerShape(prog, { path: null, pathWithheld: true, memory: true }), 'executable')]);
    assert.deepEqual(w.rules({ rule: 'memory-executable' }), ['memory-executable/high']);
    assert.equal(w.store.listFindings({ rule: 'memory-executable' })[0].program.exe.fingerprint?.sha256, 'e'.repeat(64));
});

test('B1: a changed arguments record whose script changed does not carry the old script\'s fingerprint', async (t) => {
    const w = await rig(t);
    const prog = program(33, { name: 'node', exe: '/usr/local/bin/node', script: { status: 'found', path: '/code/a.js', location: 'code', dirWorldWritable: false } });
    w.feed([w.stream.firstHello(), w.stream.started(prog), w.stream.fingerprint(prog, 'exe', 'f'.repeat(64)), w.stream.fingerprint(prog, 'script', '1'.repeat(64))]);
    w.later(5000);
    const moved = routerShape(prog, {}, { script: { status: 'found', path: '/tmp/b.js', location: 'temp', dirWorldWritable: true } });
    w.feed([w.stream.changed(moved, 'arguments', { count: 1 })]);
    const [r2] = w.store.listFindings({ rule: 'R2' });
    assert.ok(r2, `R2 for the script in /tmp; findings: ${JSON.stringify(w.rules())}`);
    assert.equal(r2.program.script.path, '/tmp/b.js');
    assert.equal(r2.program.script.fingerprint, undefined, 'the fingerprint of /code/a.js is not the fingerprint of /tmp/b.js');
    assert.equal(r2.program.exe.fingerprint?.sha256, 'f'.repeat(64), 'the executable is unchanged and keeps its fingerprint');
});

// ----- B2 -----

test('B2: a learned exited-before-read script does not make every later script of the same executable known (probe 8)', async (t) => {
    const w = await rig(t);
    const a = program(50, { name: 'node', exe: '/usr/local/bin/node', script: { status: 'exited-before-read', path: '/code/tool.js', location: 'code' } });
    w.feed([w.stream.firstHello(), w.stream.started(a), w.stream.fingerprint(a, 'exe', 'e'.repeat(64)), w.stream.exited(a)]);
    w.later(LEARNING_OVER);
    const b = program(51, { name: 'node', exe: '/usr/local/bin/node', script: { status: 'exited-before-read', path: '/root/dropper.js', location: 'private-home' } });
    w.feed([w.stream.started(b), w.stream.fingerprint(b, 'exe', 'e'.repeat(64)), w.stream.exited(b)]);
    assert.deepEqual(w.rules(), ['new-program/medium']);
    const keys = w.store.loadKnown().map((entry) => entry.key);
    assert.deepEqual(keys, [`${AGENT}|exe=sha256:${'e'.repeat(64)}|script=exited-before-read:path:/code/tool.js`]);
});

test('B2: the script part of the key carries the published path for every status that has one; a withheld path is its own key', () => {
    const at = (script) => baseline.programKey(program(1, { exe: '/usr/bin/node', fingerprint: 'a'.repeat(64), script }));
    const one = at({ status: 'exited-before-read', path: '/code/tool.js' });
    const two = at({ status: 'exited-before-read', path: '/root/dropper.js' });
    const withheld = at({ status: 'exited-before-read', path: null, pathWithheld: true });
    const bare = at({ status: 'exited-before-read' });
    assert.equal(new Set([one, two, withheld, bare]).size, 4);
    assert.match(one, /\|script=exited-before-read:path:\/code\/tool\.js$/);
    assert.match(withheld, /\|script=exited-before-read:withheld$/);
    assert.match(at({ status: 'none' }), /\|script=none$/);
});

// ----- B3 -----

for (const answer of ['too-large', 'budget', 'queue-full']) {
    test(`B3: a known program replaced at the same path whose fingerprint is final "${answer}" is a Medium entry, not known by path`, async (t) => {
        const w = await rig(t);
        const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
        w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
        w.later(LEARNING_OVER);
        const evil = program(20, { name: 'tool', exe: '/opt/app/tool' });
        w.feed([w.stream.started(evil), w.stream.unavailable(evil, 'exe', answer)]);
        assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
        assert.equal(w.store.countKnown(AGENT), 1, 'nothing is learned from an unverifiable file');
    });
}

test('B3: judged known by path at the settle time, then a late final "too-large" answer raises the Medium entry', async (t) => {
    const w = await rig(t, { settleMs: 3000 });
    const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
    w.later(LEARNING_OVER);
    const evil = program(20, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.started(evil)]);
    w.later(4000);
    assert.equal(w.processor.tick(w.clock.now()), 1, 'judged with what it had');
    assert.deepEqual(w.rules(), [], 'provisionally known by path while the fingerprint is awaited');
    w.feed([w.stream.unavailable(evil, 'exe', 'too-large')]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
});

test('B3: judged known by path at the settle time, then a late fingerprint that differs is "program changed"; one that matches stays known', async (t) => {
    const w = await rig(t, { settleMs: 3000 });
    const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
    w.later(LEARNING_OVER);
    const same = program(19, { name: 'tool', exe: '/opt/app/tool' });
    const evil = program(20, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.started(same), w.stream.started(evil)]);
    w.later(4000);
    assert.equal(w.processor.tick(w.clock.now()), 2);
    w.feed([w.stream.fingerprint(same, 'exe', 'a'.repeat(64))]);
    assert.deepEqual(w.rules(), [], 'the same file stays known');
    w.feed([w.stream.fingerprint(evil, 'exe', 'b'.repeat(64))]);
    assert.ok(w.rules().includes('program-changed/medium'), `program-changed after the late fingerprint; findings: ${JSON.stringify(w.rules())}`);
});

test('B3: outside a strict agent\'s own tree an unverifiable known program is recorded, not a finding (scan-entry treatment)', async (t) => {
    const w = await rig(t);
    const legit = program(10, { name: 'tool', exe: '/opt/app/tool', origin: 'exec' });
    w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
    w.later(LEARNING_OVER);
    const evil = program(20, { name: 'tool', exe: '/opt/app/tool', origin: 'exec' });
    w.feed([w.stream.started(evil), w.stream.unavailable(evil, 'exe', 'too-large')]);
    assert.deepEqual(w.rules(), []);
    assert.equal(w.store.listEvents({ agent: AGENT }).length, 1, 'the start is recorded');
});

// ----- M1 -----

// D1 (delta review): a silent upgrade only for an entry that was path-only because its answer had not come by the settle
// time; this test learned from a final "budget" answer before, which is now the D1 case below.
test('M1: a program learned without a fingerprint (no answer by the settle time) is upgraded by its first fingerprint after learning, not raised as new', async (t) => {
    const w = await rig(t);
    const first = program(10, { name: 'daemon', exe: '/opt/app/daemon' });
    w.feed([w.stream.firstHello(), w.stream.started(first)]);
    w.later(6000);
    assert.equal(w.processor.tick(w.clock.now()), 1, 'judged at the settle time, learned by its path');
    w.later(LEARNING_OVER);
    w.feed([w.stream.exited(first)]);
    const second = program(11, { name: 'daemon', exe: '/opt/app/daemon' });
    w.later(2000);
    w.feed([w.stream.started(second), w.stream.fingerprint(second, 'exe', 'a'.repeat(64))]);
    assert.deepEqual(w.rules(), []);
    assert.deepEqual(w.store.loadKnown().map((entry) => [entry.key, entry.exeSha256]), [[`${AGENT}|exe=sha256:${'a'.repeat(64)}|script=none`, 'a'.repeat(64)]], 'the path-keyed entry was replaced');
    // The upgraded entry is not an exact match for an unverifiable file at the same path any more (B3 applies).
    const third = program(12, { name: 'daemon', exe: '/opt/app/daemon' });
    w.later(2000);
    w.feed([w.stream.started(third), w.stream.unavailable(third, 'exe', 'too-large')]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
    // And the upgrade survives a restart.
    w.restart();
    const fourth = program(13, { name: 'daemon', exe: '/opt/app/daemon' });
    w.later(2000);
    w.feed([w.stream.started(fourth), w.stream.fingerprint(fourth, 'exe', 'a'.repeat(64))]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
});

// ----- I1 -----

test('I1: a complete snapshot judges a program that is still waiting for its fingerprint before it retires it', async (t) => {
    const w = await rig(t);
    const shell = program(77, { name: 'bash', exe: '/usr/bin/bash', signals: { devTcpRedirect: true } });
    w.feed([w.stream.firstHello(), w.stream.started(shell), w.stream.advance(800).exited(shell), w.stream.advance(200).snapshot([])]);
    assert.deepEqual(w.rules(), ['R10/high']);
    assert.equal(w.processor.status().pending, 0);
    assert.equal(w.store.counterTotals().exits, 1, 'its exit is counted once');
    w.later(10_000);
    assert.equal(w.processor.tick(w.clock.now()), 0, 'nothing is judged twice');
    assert.equal(w.store.listFindings({ rule: 'R10' })[0].count, 1);
});

test('I1: an old generation left waiting for its fingerprint is judged when a complete snapshot retires it', async (t) => {
    const w = await rig(t);
    const old = program(78, { name: 'bash', exe: '/usr/bin/bash', signals: { devTcpRedirect: true } });
    const next = program(78, { name: 'sleep', exe: '/usr/bin/sleep', gen: 2, fingerprint: '2'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.started(old), w.stream.advance(500).changed(next, 'executable'), w.stream.advance(200).snapshot([next])]);
    assert.ok(w.rules().includes('R10/high'), `the replaced generation was judged; findings: ${JSON.stringify(w.rules())}`);
    assert.equal(w.processor.status().pending, 0);
});

// ----- I3 -----

test('I3: counter keys are capped per agent whatever the decision; past the cap by executable, then one overflow key; one finding', async (t) => {
    const limits = { ...LIMITS, maxKnownProgramsPerAgent: 20 };
    const w = await rig(t, { limits });
    const agent = 'AchillesIDE/roboWorkAgent';
    const first = program(5, { agent, name: 'sleep', exe: '/usr/bin/sleep', fingerprint: 'f'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([first])]);
    w.later(LEARNING_OVER);
    const distinctKeys = () => Number(w.store.db.prepare('SELECT COUNT(DISTINCT key) AS n FROM counters WHERE agent = ?').get(agent).n);
    // Distinct scripts of one executable (the repro), then distinct executables (an attacker can vary those too).
    for (let i = 0; i < 60; i += 1) {
        const pr = program(1000 + i, { agent, name: 'python3', exe: '/usr/bin/python3.11', fingerprint: 'e'.repeat(64), script: { status: 'found', path: `/tmp/job${i}.py`, location: 'temp', dirWorldWritable: true, fingerprint: { sha256: i.toString(16).padStart(64, '0'), bytes: 10 } } });
        w.later(1000);
        w.feed([w.stream.started(pr), w.stream.exited(pr)]);
    }
    assert.ok(distinctKeys() <= 21, `program keys capped, the rest under the executable: ${distinctKeys()}`);
    for (let i = 0; i < 60; i += 1) {
        const pr = program(3000 + i, { agent, name: `x${i}`, exe: `/opt/bin/x${i}`, fingerprint: (i + 100).toString(16).padStart(64, '0') });
        w.later(1000);
        w.feed([w.stream.started(pr), w.stream.exited(pr)]);
    }
    assert.ok(distinctKeys() <= 2 * 20 + 1, `executables capped as well, then one overflow key: ${distinctKeys()}`);
    const totals = w.store.db.prepare('SELECT SUM(starts) AS starts FROM counters WHERE agent = ?').get(agent);
    assert.equal(Number(totals.starts), 121, 'every start is still counted');
    const cap = w.store.listFindings({ rule: HEALTH_RULES.tooManyPrograms, agent });
    assert.equal(cap.length, 1);
    assert.equal(cap[0].count, 1, 'said once');
    // After a restart the keys already in use are known again: no new distinct key.
    const before = distinctKeys();
    w.restart();
    const late = program(9000, { agent, name: 'new', exe: '/opt/bin/brand-new', fingerprint: '9'.repeat(64) });
    w.later(1000);
    w.feed([w.stream.started(late), w.stream.exited(late)]);
    assert.equal(distinctKeys(), before);
});

test('I3: the storage limit trims the oldest counter rows once there are no start and exit records left', async (t) => {
    const limits = { databaseBytes: 2 * 1024 * 1024, reserveBytes: 512 * 1024, maxKnownProgramsPerAgent: 5000 };
    const w = await rig(t, { limits });
    const insert = w.store.db.prepare('INSERT INTO counters (agent, key, hour, starts, exits) VALUES (?, ?, ?, 1, 1)');
    w.store.transaction(() => { for (let i = 0; i < 40_000; i += 1) insert.run('AchillesIDE/explorer', `key-${i}-${'x'.repeat(40)}`, i); });
    const rowsBefore = Number(w.store.db.prepare('SELECT COUNT(*) AS n FROM counters').get().n);
    assert.ok(w.store.storageUsage().liveBytes >= limits.databaseBytes - limits.reserveBytes, 'the counters alone are over the soft limit');
    const usage = w.store.enforceLimit();
    const left = w.store.db.prepare('SELECT COUNT(*) AS n, MIN(hour) AS oldest FROM counters').get();
    assert.ok(Number(left.n) < rowsBefore, 'counter rows were trimmed');
    assert.ok(Number(left.oldest) > 0, 'the oldest hours went first');
    assert.ok(usage.liveBytes < limits.databaseBytes - limits.reserveBytes);
    assert.equal(usage.state, 'ok');
});

// ----- I4 -----

test('I4: a foreign holder that disappears and returns is a new event: the dismissed finding opens again (probe 5)', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.hello({ holders: [SELF, 'Evil/agent'] })]);
    const finding = w.store.listFindings({ rule: HEALTH_RULES.foreignHolder })[0];
    w.store.setFindingStatus(finding.id, 'dismissed');
    w.later(3600_000);
    w.feed([w.stream.hello({ holders: [SELF] })]);
    const absent = w.store.getFinding(finding.id);
    assert.equal(absent.status, 'dismissed', 'the absence itself is not news');
    assert.equal(absent.count, 1, 'recording the absence is not a repeat');
    w.later(3600_000);
    w.feed([w.stream.hello({ holders: [SELF, 'Evil/agent'] })]);
    const back = w.store.getFinding(finding.id);
    assert.equal(back.status, 'open');
    assert.equal(back.notifyAt, w.stream.at);
});

test('I4: a hello without a holders list, or an unsupported hello, records no absence', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.hello({ holders: [SELF, 'Evil/agent'] })]);
    const finding = w.store.listFindings({ rule: HEALTH_RULES.foreignHolder })[0];
    w.store.setFindingStatus(finding.id, 'dismissed');
    w.feed([w.stream.advance(1000).hello({ holders: undefined }), w.stream.advance(1000).hello({ supported: false, reason: 'x', holders: [] })]);
    w.feed([w.stream.advance(1000).hello({ holders: [SELF, 'Evil/agent'] })]);
    assert.equal(w.store.getFinding(finding.id).status, 'dismissed', 'the same holder that never went away stays dismissed');
});

// ----- P2 -----

function stopFinding(w, prog, outcome, { requestedAt = w.stream.at } = {}) {
    const { id } = w.store.upsertFinding({ agent: AGENT, rule: 'R2', key: `stop-${prog.pid}`, severity: 'high', title: 'T', owner: { kind: 'agent', agent: AGENT, instance: prog.owner.instance, enableGeneration: '1' }, at: requestedAt });
    w.store.setFindingStop(id, { requestedAt, requestedBy: 'ana', outcome, outcomeAt: outcome === null ? null : requestedAt });
    w.processor.refreshStops();
    return id;
}

// D2 (delta review): another instance alone settles nothing; a complete snapshot without the targeted instance does.
for (const outcome of [null, 'no_answer']) {
    test(`P2: a stop with outcome ${outcome} is settled as "new instance" when a complete snapshot lists another instance and not the targeted one; the reappearance is raised`, async (t) => {
        const w = await rig(t);
        const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
        w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
        const id = stopFinding(w, prog, outcome);
        w.later(5000);
        const fresh = program(20, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-2' } });
        w.feed([w.stream.started(fresh)]);
        assert.equal(w.store.getFinding(id).stop.outcome, outcome, 'another instance appearing is not proof that the targeted one is gone');
        w.later(1000);
        w.feed([w.stream.snapshot([fresh])]);
        const stop = w.store.getFinding(id).stop;
        assert.equal(stop.outcome, 'disabled');
        assert.equal(stop.observed, 'new-instance');
        assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), ['disabled-agent-running/high']);
    });
}

test('P2: a no_answer stop is settled when a complete snapshot after the request lists no program of its instance; a later program is a reappearance', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
    const id = stopFinding(w, prog, 'no_answer');
    w.later(2000);
    w.feed([w.stream.snapshot([])]);
    assert.equal(w.store.getFinding(id).stop.observed, 'no-programs');
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), [], 'nothing runs yet');
    w.later(1000);
    const back = program(21, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-3' } });
    w.feed([w.stream.started(back)]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), ['disabled-agent-running/high']);
});

test('P2: a stop with an unknown outcome is settled when the last program of its instance exits, once coverage is complete', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
    const id = stopFinding(w, prog, null);
    w.later(2000);
    w.feed([w.stream.exited(prog)]);
    assert.equal(w.store.getFinding(id).stop.observed, 'no-programs');
    // After a restart the live table is empty: that is no evidence, so a stop requested then is not settled by an exit.
    const w2 = await rig(t);
    const other = program(11, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    const id2 = stopFinding(w2, other, null);
    w2.feed([w2.stream.started(other)]);
    w2.later(1000);
    w2.feed([w2.stream.exited(other)]);
    assert.equal(w2.store.getFinding(id2).stop.outcome, null, 'no complete snapshot was seen: not settled');
});

// Coordinator decision (after review fix batch 1): a gap settles nothing by itself; the next complete snapshot decides.
test('P2: a gap settles nothing; the next complete snapshot that still lists the instance records "not disabled" and no reappearance follows', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
    const id = stopFinding(w, prog, 'no_answer');
    w.later(1000);
    w.feed([w.stream.snapshot([prog])]);
    assert.equal(w.store.getFinding(id).stop.outcome, 'no_answer', 'without a gap a snapshot that still lists it decides nothing (the container may be going down)');
    w.later(1000);
    w.feed([w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    assert.equal(w.store.getFinding(id).stop.outcome, 'no_answer', 'a gap settles nothing by itself');
    w.later(STOP_GRACE_MS);
    w.feed([w.stream.snapshot([prog])]);
    const stop = w.store.getFinding(id).stop;
    assert.deepEqual([stop.outcome, stop.observed], ['not_disabled', 'same-instance']);
    assert.equal(w.store.listAudit({ action: 'finding.stop_observed' })[0].detail.outcome, 'not_disabled');
    w.later(STOP_GRACE_MS);
    w.feed([w.stream.started(program(30, { name: 'more', exe: '/usr/bin/more', fingerprint: 'b'.repeat(64) }))]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), [], 'not disabled: no "running again" later');
});

test('P2: a gap, then a complete snapshot without any program of the agent: "disabled" (observed no-programs), and a later program is a reappearance', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    const other = program(11, { agent: 'AchillesIDE/roboWorkAgent', name: 'x', fingerprint: 'c'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog, other])]);
    const id = stopFinding(w, prog, 'no_answer');
    w.later(1000);
    w.feed([w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    assert.equal(w.store.getFinding(id).stop.outcome, 'no_answer');
    w.later(1000);
    w.feed([w.stream.snapshot([other])]);
    assert.deepEqual([w.store.getFinding(id).stop.outcome, w.store.getFinding(id).stop.observed], ['disabled', 'no-programs']);
    w.later(1000);
    w.feed([w.stream.started(program(31, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-4' } }))]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), ['disabled-agent-running/high']);
});

test('P2: final outcomes (not_sent, refused, stale_target, instance_not_found) are never settled from observation', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
    const ids = ['not_sent', 'refused', 'stale_target', 'instance_not_found'].map((outcome, index) => stopFinding(w, { ...prog, pid: 100 + index }, outcome));
    w.later(2000);
    w.feed([w.stream.snapshot([])]);
    w.feed([w.stream.started(program(40, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-9' } }))]);
    for (const id of ids) assert.equal(w.store.getFinding(id).stop.observed, undefined);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), []);
});

// ----- B3, the late answer after the program is gone (delta) -----

for (const [label, answer, expected] of [['a final "too-large"', 'too-large', 'program-unverifiable/medium'], ['a fingerprint that differs', 'sha', 'program-changed/medium']]) {
    test(`B3: a program judged known by path that exits before ${label} arrives is still judged on the answer`, async (t) => {
        const w = await rig(t, { settleMs: 3000 });
        const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
        w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
        w.later(LEARNING_OVER);
        // Exits after the settle time (judged while live), and exits before it (judged from pending at the settle time).
        const late = program(20, { name: 'tool', exe: '/opt/app/tool' });
        const early = program(21, { name: 'tool', exe: '/opt/app/tool' });
        w.feed([w.stream.started(late), w.stream.started(early), w.stream.exited(early)]);
        w.later(4000);
        assert.equal(w.processor.tick(w.clock.now()), 2);
        w.feed([w.stream.exited(late)]);
        assert.deepEqual(w.rules(), []);
        const say = (prog) => (answer === 'sha' ? w.stream.fingerprint(prog, 'exe', 'b'.repeat(64)) : w.stream.unavailable(prog, 'exe', answer));
        w.feed([say(late)]);
        assert.ok(w.rules().includes(expected), `after the exit: ${JSON.stringify(w.rules())}`);
        const count = w.store.listFindings({ rule: expected.split('/')[0] })[0].count;
        w.feed([say(early)]);
        assert.equal(w.store.listFindings({ rule: expected.split('/')[0] })[0].count, count + 1, 'the program that exited before the settle time as well');
    });
}

test('B3: a program judged known by path whose answer comes in a snapshot is judged on it; one retired by a snapshot still waits for its answer', async (t) => {
    const w = await rig(t, { settleMs: 3000 });
    const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.firstHello(), w.stream.started(legit), w.stream.fingerprint(legit, 'exe', 'a'.repeat(64)), w.stream.exited(legit)]);
    w.later(LEARNING_OVER);
    const evil = program(20, { name: 'tool', exe: '/opt/app/tool' });
    const gone = program(22, { name: 'tool', exe: '/opt/app/tool' });
    w.feed([w.stream.started(evil), w.stream.started(gone)]);
    w.later(4000);
    w.processor.tick(w.clock.now());
    w.feed([w.stream.snapshot([{ ...evil, exe: { ...evil.exe, fingerprint: { unavailable: 'too-large', reason: 'x' } } }])]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium'], 'the snapshot carried the answer for one; it retired the other');
    w.feed([w.stream.unavailable(gone, 'exe', 'budget')]);
    assert.equal(w.store.listFindings({ rule: 'program-unverifiable' })[0].count, 2, 'the retired one is judged on its late answer');
});

// ----- M1 delta: an exited-before-read script is not replaced by an upgrade -----

test('M1: only an entry learned without an executable fingerprint is upgraded; a script status change does not replace a learned entry', async (t) => {
    const w = await rig(t);
    const scriptAt = (pid, script) => program(pid, { name: 'node', exe: '/usr/local/bin/node', fingerprint: 'e'.repeat(64), script });
    const ebr = { status: 'exited-before-read', path: '/code/tool.js', location: 'code' };
    w.feed([w.stream.firstHello(), w.stream.started(scriptAt(10, ebr)), w.stream.exited(scriptAt(10, ebr))]);
    w.later(LEARNING_OVER);
    const found = scriptAt(11, { status: 'found', path: '/code/tool.js', location: 'code', dirWorldWritable: false, fingerprint: { sha256: '5'.repeat(64), bytes: 1 } });
    w.feed([w.stream.started(found), w.stream.exited(found)]);
    w.later(1000);
    w.feed([w.stream.started(scriptAt(12, ebr)), w.stream.exited(scriptAt(12, ebr))]);
    const keys = w.store.loadKnown().map((entry) => entry.key);
    assert.ok(keys.includes(`${AGENT}|exe=sha256:${'e'.repeat(64)}|script=exited-before-read:path:/code/tool.js`), 'the learned entry is still there');
    assert.equal(w.store.listFindings({ rule: 'new-program' }).filter((finding) => finding.program.script.status === 'exited-before-read').length, 0, 'the third run is known');
});

// ----- P2 delta: nothing is settled for an agent that is switched off -----

test('P2: a pending stop of an agent whose monitoring is off is not settled by a snapshot or a gap', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([prog])]);
    const id = stopFinding(w, prog, 'no_answer');
    w.processor.agents.update(AGENT, { monitoring: false });
    w.processor.agentSwitchedOff(AGENT);
    w.later(1000);
    w.feed([w.stream.snapshot([]), w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    assert.equal(w.store.getFinding(id).stop.outcome, 'no_answer');
});

// ----- delta review D1, D2, D4, D5 -----

test('D1: an entry learned path-only from a final "too-large" answer: a replaced smaller binary at the path is "program unverifiable", then adopted', async (t) => {
    const w = await rig(t);
    const big = program(10, { name: 'runner', exe: '/opt/llm/runner' });
    w.feed([w.stream.firstHello(), w.stream.started(big), w.stream.unavailable(big, 'exe', 'too-large')]);
    assert.equal(w.store.loadKnown()[0].exeUnavailable, 'too-large', 'the entry records why it has no fingerprint');
    w.later(LEARNING_OVER);
    w.feed([w.stream.exited(big)]);
    const evil = program(11, { name: 'runner', exe: '/opt/llm/runner' });
    w.later(1000);
    w.feed([w.stream.started(evil), w.stream.fingerprint(evil, 'exe', 'b'.repeat(64))]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
    // Adopted after the finding: the same file again is quiet.
    const again = program(12, { name: 'runner', exe: '/opt/llm/runner' });
    w.later(1000);
    w.feed([w.stream.started(again), w.stream.fingerprint(again, 'exe', 'b'.repeat(64))]);
    assert.equal(w.store.listFindings({ rule: 'program-unverifiable' })[0].count, 1);
    assert.deepEqual(w.store.loadKnown().map((entry) => [entry.exeSha256, entry.exeUnavailable]), [['b'.repeat(64), null]]);
});

test('D1: outside a strict agent\'s own tree the same case is recorded, and adopted', async (t) => {
    const w = await rig(t);
    const big = program(10, { name: 'runner', exe: '/opt/llm/runner', origin: 'exec' });
    w.feed([w.stream.firstHello(), w.stream.started(big), w.stream.unavailable(big, 'exe', 'budget')]);
    w.later(LEARNING_OVER);
    const evil = program(11, { name: 'runner', exe: '/opt/llm/runner', origin: 'exec' });
    w.feed([w.stream.started(evil), w.stream.fingerprint(evil, 'exe', 'b'.repeat(64))]);
    assert.deepEqual(w.rules(), []);
    assert.equal(w.store.listEvents({ agent: AGENT }).length, 1, 'recorded');
    assert.equal(w.store.loadKnown()[0].exeSha256, 'b'.repeat(64));
});

test('D2: a canary of the agent running beside the targeted instance settles nothing, and the target\'s next program raises nothing (canary.mjs)', async (t) => {
    const w = await rig(t);
    const main = program(20, { name: 'srv', exe: '/usr/bin/srv', fingerprint: '3'.repeat(64), ownerExtra: { instance: 'i-main' } });
    const canary = program(40, { name: 'srv', exe: '/usr/bin/srv', fingerprint: '3'.repeat(64), ownerExtra: { instance: 'i-canary', canary: true, container: 'ploinky_AchillesIDE_explorer_canary' } });
    w.feed([w.stream.firstHello(), w.stream.snapshot([main, canary])]);
    const id = stopFinding(w, main, null);
    w.later(60_000);
    w.feed([w.stream.snapshot([main, canary])]);
    assert.equal(w.store.getFinding(id).stop.outcome, null);
    w.later(1000);
    w.feed([w.stream.started(program(21, { name: 'srv', exe: '/usr/bin/srv', fingerprint: '3'.repeat(64), ownerExtra: { instance: 'i-main' } }))]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), []);
    // Only the canary left: the targeted instance is gone, and a canary is not another instance of the agent.
    w.later(1000);
    w.feed([w.stream.snapshot([canary])]);
    assert.deepEqual([w.store.getFinding(id).stop.outcome, w.store.getFinding(id).stop.observed], ['disabled', 'no-programs']);
});

test('D4: a database from before the script-path keys: an old exited-before-read entry is rewritten to the path of the first run and stays known', async (t) => {
    const directory = await tempDir(t, 'sm-fixcore-');
    const file = path.join(directory, 'm.sqlite');
    const clock = createClock();
    const old = `${AGENT}|exe=sha256:${'e'.repeat(64)}|script=exited-before-read`;
    {
        const store = openStore({ path: file, now: clock.now });
        store.insertKnown({ agent: AGENT, key: old, exeKey: `exe=sha256:${'e'.repeat(64)}`, name: 'node', exePath: '/usr/local/bin/node', exeSha256: 'e'.repeat(64), scriptPath: null, scriptSha256: null, at: clock.now() });
        store.insertKnown({ agent: AGENT, key: `${AGENT}|exe=sha256:${'f'.repeat(64)}|script=none`, exeKey: `exe=sha256:${'f'.repeat(64)}`, name: 'sh', exePath: '/bin/sh', exeSha256: 'f'.repeat(64), scriptPath: null, scriptSha256: null, at: clock.now() });
        store.updateAgent(AGENT, {});
        // As a database written before the migration: it is not recorded as applied.
        store.db.prepare(`DELETE FROM schema_migrations WHERE name = 'core-006-legacy-script-keys'`).run();
        store.close();
    }
    const store = openStore({ path: file, now: clock.now });
    t.after(() => store.close());
    assert.deepEqual(store.loadKnown().map((entry) => entry.key).sort(), [`${AGENT}|exe=sha256:${'e'.repeat(64)}|script=exited-before-read:legacy`, `${AGENT}|exe=sha256:${'f'.repeat(64)}|script=none`].sort(), 'only the old non-found key is marked');
    store.ensureAgent(AGENT, clock.now());
    store.updateAgent(AGENT, { firstSeen: 1, learningUntil: 0 });
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now });
    const stream = createStream({ at: clock.now() });
    for (let index = 0; index < 3; index += 1) {
        const run = program(60 + index, { name: 'node', exe: '/usr/local/bin/node', script: { status: 'exited-before-read', path: '/code/tool.js', location: 'other' } });
        processor.processBatch(asItems([stream.advance(1000).started(run), stream.fingerprint(run, 'exe', 'e'.repeat(64)), stream.exited(run)]));
    }
    assert.deepEqual(store.listFindings().map((finding) => finding.rule), [], 'the learned tool stays known');
    assert.ok(store.loadKnown().some((entry) => entry.key === `${AGENT}|exe=sha256:${'e'.repeat(64)}|script=exited-before-read:path:/code/tool.js`), 'rewritten to the new key');
    // Another script path of the same executable is not covered by the rewritten entry (B2).
    const other = program(70, { name: 'node', exe: '/usr/local/bin/node', script: { status: 'exited-before-read', path: '/root/dropper.js', location: 'private-home' } });
    processor.processBatch(asItems([stream.advance(1000).started(other), stream.fingerprint(other, 'exe', 'e'.repeat(64)), stream.exited(other)]));
    assert.deepEqual(store.listFindings().map((finding) => finding.rule), ['new-program']);
});

test('D5: more programs awaiting a late answer than are kept: counted, and one degraded coverage note the first time', async (t) => {
    const directory = await tempDir(t, 'sm-fixcore-');
    const clock = createClock();
    const store = openStore({ path: path.join(directory, 'm.sqlite'), now: clock.now });
    t.after(() => store.close());
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now, settleMs: 3000, maxProvisional: 2 });
    const stream = createStream({ at: clock.now() });
    const feed = (records) => processor.processBatch(asItems(records));
    const legit = program(10, { name: 'tool', exe: '/opt/app/tool' });
    feed([stream.firstHello(), stream.started(legit), stream.fingerprint(legit, 'exe', 'a'.repeat(64)), stream.exited(legit)]);
    stream.advance(LEARNING_OVER);
    const waiting = [20, 21, 22, 23].map((pid) => program(pid, { name: 'tool', exe: '/opt/app/tool' }));
    feed(waiting.map((prog) => stream.started(prog)));
    stream.advance(4000);
    processor.tick(stream.at);
    feed(waiting.map((prog) => stream.exited(prog)));
    assert.equal(processor.status().provisionalEvicted, 2);
    const notes = store.listGaps({}).filter((gap) => gap.reason === 'degraded');
    assert.equal(notes.length, 1, 'once');
    assert.match(notes[0].detail, /late/);
    const { bannersFor } = await import('../lib/ops/status.mjs');
    const quiet = { stream: { connected: true, ageMs: 1 }, deployment: { supported: true }, coverage: { degraded: false }, storage: { nearlyFull: false }, scanner: { state: 'ok' } };
    assert.ok(bannersFor({ ...quiet, processor: processor.status() }).some((banner) => banner.code === 'late-answers-dropped'));
    assert.equal(bannersFor({ ...quiet, processor: { provisionalEvicted: 0 } }).some((banner) => banner.code === 'late-answers-dropped'), false);
});

// Coordinator decision after the delta review: Ploinky's disable never selects canary records (plan 4.4), so a canary that
// keeps running after a stop of the primary is expected and is not "disabled agent is running again".
test('D2 follow-up: after a settled stop, a canary program of the agent raises nothing; a non-canary program raises the High finding', async (t) => {
    const w = await rig(t);
    const main = program(10, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64) });
    w.feed([w.stream.firstHello(), w.stream.snapshot([main])]);
    const id = stopFinding(w, main, 'disabled');
    w.later(STOP_GRACE_MS + 1000);
    const canary = program(40, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'i-canary', canary: true, container: 'ploinky_AchillesIDE_explorer_canary' } });
    w.feed([w.stream.started(canary)]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), [], 'a canary is not the disabled agent');
    assert.equal(w.store.getFinding(id).stop.resumedAt, undefined, 'the stop still waits for a real reappearance');
    w.later(1000);
    w.feed([w.stream.started(program(41, { name: 'svc', exe: '/usr/bin/svc', fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'i-back' } }))]);
    assert.deepEqual(w.rules({ rule: HEALTH_RULES.runningAgain }), ['disabled-agent-running/high']);
});
