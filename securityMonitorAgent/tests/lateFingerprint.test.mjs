// A boot-time program whose executable fingerprint the Router sends after the settle time (DS004, "Known only by path"):
// it is judged again when the late fingerprint arrives, in the learning window and after it. Real rules and baseline.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import * as baseline from '../lib/baseline.mjs';
import { createProcessor } from '../lib/processor.mjs';
import * as rules from '../lib/rules.mjs';
import { MS_HOUR } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/explorer';
const SETTLE = 3000;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const EXE = '/opt/app/tool';

async function rig(t, { scans = null, maxProvisional } = {}) {
    const directory = await tempDir(t, 'sm-late-');
    const clock = createClock();
    const store = openStore({ path: path.join(directory, 'm.sqlite'), now: clock.now });
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now, settleMs: SETTLE, scans, ...(maxProvisional ? { maxProvisional } : {}) });
    const stream = createStream({ at: clock.now() });
    const w = { store, processor, stream, clock };
    w.feed = (records) => { processor.processBatch(asItems(records)); clock.set(Math.max(clock.now(), stream.at)); };
    // The program is started, and the settle time passes without an answer for its executable.
    w.settle = (prog) => { w.feed([stream.started(prog)]); stream.advance(SETTLE + 1000); processor.tick(stream.at); clock.set(stream.at); };
    w.rules = () => store.listFindings({ limit: 500 }).map((finding) => `${finding.rule}/${finding.severity}`).sort();
    // R7 (a known name under another fingerprint) fires together with program-changed: the tests that are specifically about
    // program-changed leave it out.
    w.rulesNoR7 = () => store.listFindings({ limit: 500 }).filter((finding) => finding.rule !== 'R7').map((finding) => `${finding.rule}/${finding.severity}`).sort();
    w.keys = () => store.loadKnown().map((entry) => entry.key).sort();
    // Ends the learning window of the agent (after its first program has opened it).
    w.endLearning = () => { stream.advance(25 * MS_HOUR); clock.set(stream.at); };
    return w;
}

const pathKey = `${AGENT}|exe=path:${EXE}|script=none`;
const shaKey = (sha) => `${AGENT}|exe=sha256:${sha}|script=none`;

test('learning, late sha: one row with the sha, no path-only row left, no finding, the scan request carries the sha', async (t) => {
    const requests = [];
    const w = await rig(t, { scans: { request: (request) => { requests.push([request.which, request.program.exe.fingerprint?.sha256 ?? null]); return { events: [] }; } } });
    const prog = program(10, { name: 'tool', exe: EXE });
    w.settle(prog);
    assert.deepEqual(w.keys(), [pathKey], 'judged at the settle point with the path');
    assert.deepEqual(requests, [], 'nothing to scan before the fingerprint');
    w.feed([w.stream.fingerprint(prog, 'exe', SHA_A)]);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)], 'one row, keyed by the fingerprint');
    const [row] = w.store.loadKnown();
    assert.equal(row.exeSha256, SHA_A);
    assert.equal(row.exeUnavailable ?? null, null);
    assert.deepEqual(w.rules(), []);
    assert.deepEqual(requests, [['exe', SHA_A]]);
    // After the window the same file is known.
    w.endLearning();
    w.feed([w.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    assert.deepEqual(w.rules(), []);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
});

test('learning, late sha after the program exited: the answer is still applied to the row', async (t) => {
    const w = await rig(t);
    const prog = program(10, { name: 'tool', exe: EXE });
    w.settle(prog);
    w.feed([w.stream.exited(prog)]);
    w.feed([w.stream.fingerprint(prog, 'exe', SHA_A)]);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
});

test('learning, a second program of the same path while the first one is awaited: one row, upgraded by the answers', async (t) => {
    const w = await rig(t);
    const first = program(10, { name: 'tool', exe: EXE });
    const second = program(11, { name: 'tool', exe: EXE });
    w.settle(first);
    w.settle(second);
    assert.deepEqual(w.keys(), [pathKey]);
    w.feed([w.stream.fingerprint(first, 'exe', SHA_A), w.stream.fingerprint(second, 'exe', SHA_A)]);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
    assert.deepEqual(w.rules(), []);
});

test('after learning, a row learned with a sha and the same path with another sha at once: program-changed', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.started(program(10, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    w.endLearning();
    w.feed([w.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_B }))]);
    assert.deepEqual(w.rulesNoR7(), ['program-changed/medium']);
});

test('after learning, a row learned with a sha and the same path with another sha after the settle time: program-changed', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.started(program(10, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    w.endLearning();
    const late = program(12, { name: 'tool', exe: EXE });
    w.settle(late);
    assert.deepEqual(w.rulesNoR7(), [], 'known by path while the answer is awaited');
    w.feed([w.stream.fingerprint(late, 'exe', SHA_B)]);
    assert.deepEqual(w.rulesNoR7(), ['program-changed/medium']);
});

test('after learning, a row learned path-only (the answer never came) and later a run with a sha: the row takes the sha, no finding', async (t) => {
    const w = await rig(t);
    const first = program(10, { name: 'tool', exe: EXE });
    w.settle(first);
    w.feed([w.stream.exited(first)]);
    assert.deepEqual(w.keys(), [pathKey]);
    w.endLearning();
    w.feed([w.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    assert.deepEqual(w.rulesNoR7(), [], 'DS004: the first fingerprint of a program known by path is taken, not judged against nothing');
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
    // From then on another file at that path is a change.
    w.feed([w.stream.started(program(12, { name: 'tool', exe: EXE, fingerprint: SHA_B }))]);
    assert.deepEqual(w.rulesNoR7(), ['program-changed/medium']);
});

test('after learning, a restart of a known program with a late sha: no finding, the row is touched and not duplicated, in and after the window', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.started(program(10, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    // Still in the learning window.
    const inWindow = program(11, { name: 'tool', exe: EXE });
    w.settle(inWindow);
    w.feed([w.stream.fingerprint(inWindow, 'exe', SHA_A)]);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)], 'no path-only row in the window');
    w.endLearning();
    const after = program(12, { name: 'tool', exe: EXE });
    w.settle(after);
    w.feed([w.stream.fingerprint(after, 'exe', SHA_A)]);
    assert.deepEqual(w.rules(), []);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
});

test('a final Router reason keeps its meaning: learned path-only, a later fingerprint is program-unverifiable only in a strict own tree, and a final answer on a known sha row is unverifiable', async (t) => {
    const w = await rig(t);
    const big = program(10, { name: 'tool', exe: EXE });
    w.feed([w.stream.started(big), w.stream.unavailable(big, 'exe', 'too-large')]);
    assert.deepEqual(w.keys(), [pathKey]);
    assert.equal(w.store.loadKnown()[0].exeUnavailable, 'too-large');
    w.endLearning();
    w.feed([w.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    assert.deepEqual(w.rules(), ['program-unverifiable/medium']);
    assert.deepEqual(w.keys(), [shaKey(SHA_A)]);
});

test('a path-only row awaiting its answer is held in the bounded provisional map', async (t) => {
    const w = await rig(t, { maxProvisional: 2 });
    const progs = [10, 11, 12, 13].map((pid) => program(pid, { name: `p${pid}`, exe: `/opt/app/p${pid}` }));
    for (const prog of progs) w.feed([w.stream.started(prog)]);
    w.stream.advance(SETTLE + 1000);
    w.processor.tick(w.stream.at);
    w.feed(progs.map((prog) => w.stream.exited(prog)));
    assert.equal(w.processor.status().provisionalEvicted, 2);
});

test('R7(a) parity, in learning: a restart awaited at the settle time whose late sha is another file than the known one raises as the timely sha does', async (t) => {
    const timely = await rig(t);
    timely.feed([timely.stream.started(program(10, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    timely.feed([timely.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_B }))]);
    assert.ok(timely.rules().includes('R7/high'), 'the timely swap raises R7');
    const late = await rig(t);
    late.feed([late.stream.started(program(10, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    const restart = program(11, { name: 'tool', exe: EXE });
    late.settle(restart);
    late.feed([late.stream.fingerprint(restart, 'exe', SHA_B)]);
    assert.deepEqual(late.rules(), timely.rules());
    assert.equal(late.store.listFindings({ rule: 'R7' }).length, 1, 'raised once');
});

test('R7(a) parity, after learning: a path-only row upgraded by a late sha while the name is known with a sha elsewhere raises as the timely sha does', async (t) => {
    const OTHER = '/opt/other/tool';
    const make = async () => {
        const w = await rig(t);
        const first = program(10, { name: 'tool', exe: EXE });
        w.settle(first);
        w.feed([w.stream.exited(first)]);
        w.feed([w.stream.started(program(12, { name: 'tool', exe: OTHER, fingerprint: SHA_A }))]);
        w.endLearning();
        return w;
    };
    const timely = await make();
    timely.feed([timely.stream.started(program(20, { name: 'tool', exe: EXE, fingerprint: SHA_B }))]);
    assert.ok(timely.rules().includes('R7/high'), 'the timely run raises R7');
    const late = await make();
    const run = program(21, { name: 'tool', exe: EXE });
    late.settle(run);
    late.feed([late.stream.fingerprint(run, 'exe', SHA_B)]);
    assert.deepEqual(late.rules(), timely.rules());
    assert.deepEqual(late.keys(), timely.keys());
});

test('a late final answer is recorded on the entry learned path-only: a later run with a sha is program-unverifiable, as for the timely answer', async (t) => {
    const w = await rig(t);
    const first = program(10, { name: 'tool', exe: EXE });
    w.settle(first);
    w.feed([w.stream.unavailable(first, 'exe', 'restricted')]);
    assert.deepEqual(w.keys(), [pathKey], 'still one row');
    assert.equal(w.store.loadKnown()[0].exeUnavailable, 'restricted');
    w.endLearning();
    w.feed([w.stream.started(program(11, { name: 'tool', exe: EXE, fingerprint: SHA_A }))]);
    assert.deepEqual(w.rulesNoR7(), ['program-unverifiable/medium']);
});

test('late script fingerprint upgrades learning and detects a later changed script', async (t) => {
    const w = await rig(t);
    const script = { status: 'found', path: '/opt/app/main.js', location: 'code' };
    const first = program(40, { name: 'node', fingerprint: SHA_A, script });
    w.settle(first);
    w.feed([w.stream.fingerprint(first, 'script', SHA_A)]);
    assert.equal(w.store.loadKnown()[0].scriptSha256, SHA_A);
    w.endLearning();
    const next = program(41, { name: 'node', fingerprint: SHA_A, script });
    w.settle(next);
    assert.deepEqual(w.rulesNoR7(), []);
    w.feed([w.stream.fingerprint(next, 'script', SHA_B)]);
    assert.ok(w.rulesNoR7().includes('program-changed/medium'));
});

test('snapshot adopts changed facts and handles late fingerprint once', async (t) => {
    const requests = [];
    const w = await rig(t, { scans: { request: (r) => { requests.push(r.which); return { events: [] }; } } });
    const first = program(50, { name: 'tool', exe: EXE });
    w.settle(first);
    const changed = structuredClone(first);
    changed.exe.deleted = true;
    changed.exe.fingerprint = { sha256: SHA_A, bytes: 10 };
    w.feed([w.stream.gap({}), w.stream.snapshot([changed]), w.stream.snapshot([changed])]);
    const findings = w.store.listFindings({ rule: 'R1' });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].count, 1);
    assert.deepEqual(requests, ['exe']);
    assert.equal(first.exe.fingerprint, undefined);
});

test('late unavailable script is recorded and a later hash is unverifiable', async (t) => {
    const w = await rig(t);
    const script = { status: 'found', path: '/opt/app/main.js', location: 'code' };
    const first = program(60, { name: 'node', fingerprint: SHA_A, script });
    w.settle(first);
    w.feed([w.stream.unavailable(first, 'script', 'too-large')]);
    assert.equal(w.store.loadKnown()[0].scriptUnavailable, 'too-large');
    w.endLearning();
    const next = program(61, { name: 'node', fingerprint: SHA_A, script: { ...script, fingerprint: { sha256: SHA_B, bytes: 10 } } });
    w.feed([w.stream.started(next)]);
    assert.ok(w.rulesNoR7().includes('program-unverifiable/medium'));
    assert.equal(w.store.loadKnown()[0].scriptSha256, SHA_B);
});

test('two late fingerprints upgrade one learning entry in either order', async (t) => {
    for (const order of [['exe', 'script'], ['script', 'exe']]) {
        const w = await rig(t);
        const script = { status: 'found', path: '/opt/app/main.js', location: 'code' };
        const prog = program(90, { name: 'node', exe: '/usr/bin/node', script });
        w.settle(prog);
        for (const which of order) w.feed([w.stream.fingerprint(prog, which, which === 'exe' ? SHA_A : SHA_B)]);
        const rows = w.store.loadKnown();
        assert.equal(rows.length, 1, order.join(','));
        assert.equal(rows[0].exeSha256, SHA_A);
        assert.equal(rows[0].scriptSha256, SHA_B);
    }
});
