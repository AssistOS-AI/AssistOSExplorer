import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import * as baseline from '../lib/baseline.mjs';
import { createProcessor } from '../lib/processor.mjs';
import { METRICS } from '../lib/resourceAlerts.mjs';
import * as rules from '../lib/rules.mjs';
import { normalizeSettings } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const MiB = 1024 * 1024;
async function setup(t, alerts = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const store = openStore({ path: path.join(directory, 'monitor.sqlite'), now: clock.now });
    t.after(() => store.close());
    const settings = normalizeSettings({ resourceAlerts: alerts });
    store.writeSettings(settings);
    const make = () => createProcessor({ store, rules, baseline, self: 'AchillesIDE/securityMonitorAgent', now: clock.now });
    return { store, processor: make(), make, stream: createStream({ at: clock.now() }), clock };
}
const feed = (processor, ...records) => processor.processBatch(asItems(records));
function sample(prog, ms, { cpu = 0, rss = 0, read = 0, write = 0, files = 0, age = 0, status = 'ok' } = {}) {
    return [prog.pid, prog.start, prog.gen, cpu, rss, { v: 1, bootId: '1234567890abcdef', sampledBootMs: ms, ageSeconds: age,
        io: { readBytes: String(read), writeBytes: String(write), sampledBootMs: ms, status: 'ok' },
        openFiles: { allocatedBytes: String(files), sampledBootMs: ms, status, examinedFds: 2, uniqueFiles: 1 } }];
}

test('all six resource thresholds include equality for a learning program', async (t) => {
    const alerts = Object.fromEntries(Object.keys(METRICS).map((key) => [key, { enabled: true, threshold: key === 'cpu' ? 100 : 1, severity: 'medium', ...(['cpu', 'memory', 'diskIo'].includes(key) ? { sustainSeconds: 0 } : {}) }]));
    const { store, processor, stream } = await setup(t, alerts);
    const prog = program(10, { fingerprint: 'a'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    feed(processor, stream.usage([sample(prog, 1000)]));
    feed(processor, stream.advance(1000).usage([sample(prog, 2000, { cpu: 1, rss: MiB, read: 0, write: MiB, files: MiB, age: 60 })]));
    for (const [key, metric] of Object.entries(METRICS)) {
        const findings = store.listFindings({ rule: metric.rule });
        assert.equal(findings.length, 1, key);
        assert.equal(findings[0].severity, 'medium');
        assert.equal(findings[0].facts.metric, key);
        assert.equal(findings[0].facts.unit, metric.unit);
        assert.equal(findings[0].facts.threshold, key === 'cpu' ? 100 : 1);
    }
});

test('resource alerts default off and older usage tuples remain safe', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { fingerprint: 'a'.repeat(64) });
    feed(processor, stream.snapshot([prog]), stream.usage([[10, 100, 1, 1000, MiB * 10000]]));
    feed(processor, stream.advance(1000).usage([sample(prog, 1000, { cpu: 2000, rss: MiB * 10000, write: MiB * 20000, files: MiB * 20000, age: 100000 })]));
    for (const metric of Object.values(METRICS)) assert.equal(store.listFindings({ rule: metric.rule }).length, 0);
});

test('memory requires consecutive high observations from the first high sample', async (t) => {
    const { store, processor, stream } = await setup(t, { memory: { enabled: true, threshold: 1, sustainSeconds: 2 } });
    const prog = program(20, { fingerprint: 'b'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    const usage = (ms, rss) => stream.advance(1000).usage([sample(prog, ms, { rss })]);
    feed(processor, usage(1000, MiB), usage(2000, MiB));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 0);
    feed(processor, usage(3000, 0), usage(4000, MiB), usage(5000, MiB));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 0);
    feed(processor, usage(6000, MiB));
    const findings = store.listFindings({ rule: METRICS.memory.rule });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].facts.observedSeconds, 2);
    assert.equal(findings[0].facts.sustainSeconds, 2);
});

test('instant alerts deduplicate replay and survive restart and generation changes, and count each PID', async (t) => {
    const { store, processor, make, stream } = await setup(t, { runtime: { enabled: true, threshold: 1 } });
    const first = program(30, { fingerprint: 'c'.repeat(64) });
    feed(processor, stream.snapshot([first]));
    const record = stream.usage([sample(first, 1000, { age: 60 })]);
    feed(processor, record);
    feed(processor, record);
    assert.equal(store.listFindings({ rule: METRICS.runtime.rule }).length, 1);
    const next = make();
    const changed = { ...first, gen: 2 };
    feed(next, stream.advance(1000).snapshot([changed]));
    feed(next, stream.usage([sample(changed, 2000, { age: 61 })]));
    let findings = store.listFindings({ rule: METRICS.runtime.rule });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].count, 1);
    const other = program(31, { fingerprint: 'c'.repeat(64) });
    feed(next, stream.snapshot([changed, other]), stream.usage([sample(other, 3000, { age: 60 })]));
    findings = store.listFindings({ rule: METRICS.runtime.rule });
    // One finding per program since the alerts are grouped: the other process raises its count and is the one shown.
    assert.deepEqual(findings.map((finding) => [finding.count, finding.program.pid]), [[2, 31]]);
});

test('unknown usage values do not produce alerts and partial open-file measurements are marked', async (t) => {
    const { store, processor, stream } = await setup(t, { diskFootprint: { enabled: true, threshold: 1 }, runtime: { enabled: true, threshold: 1 } });
    const prog = program(40, { fingerprint: 'd'.repeat(64) });
    feed(processor, stream.snapshot([prog]), stream.usage([[40, 400, 1, null, null]]));
    assert.equal(store.listFindings({ rule: METRICS.runtime.rule }).length, 0);
    assert.equal(store.listFindings({ rule: METRICS.diskFootprint.rule }).length, 0);
    feed(processor, stream.advance(1000).usage([sample(prog, 1000, { files: MiB, status: 'partial' })]));
    const finding = store.listFindings({ rule: METRICS.diskFootprint.rule })[0];
    assert.equal(finding.facts.partial, true);
});

test('disabled agents and per-agent rule exceptions suppress resource alerts', async (t) => {
    const { store, processor, stream } = await setup(t, { runtime: { enabled: true, threshold: 1 } });
    const excluded = program(50, { fingerprint: 'e'.repeat(64) });
    const off = program(51, { agent: 'AchillesIDE/gitAgent', fingerprint: 'f'.repeat(64) });
    feed(processor, stream.snapshot([excluded, off]));
    processor.agents.update('AchillesIDE/explorer', { exceptions: [METRICS.runtime.rule] });
    processor.agents.update('AchillesIDE/gitAgent', { monitoring: false });
    processor.agentSwitchedOff('AchillesIDE/gitAgent');
    feed(processor, stream.advance(1000).usage([sample(excluded, 1000, { age: 60 }), sample(off, 1000, { age: 60 })]));
    assert.equal(store.listFindings({ rule: METRICS.runtime.rule }).length, 0);
});

test('transaction rollback permits the same resource breach to be retried', async (t) => {
    const { store, processor, stream } = await setup(t, { runtime: { enabled: true, threshold: 1 } });
    const prog = program(60, { fingerprint: 'a'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    const breach = stream.advance(1000).usage([sample(prog, 1000, { age: 60 })]);
    const original = store.setCursor;
    store.setCursor = () => { throw new Error('injected failure'); };
    assert.throws(() => feed(processor, breach), /injected failure/);
    store.setCursor = original;
    assert.equal(store.listFindings({ rule: METRICS.runtime.rule }).length, 0);
    feed(processor, breach);
    assert.equal(store.listFindings({ rule: METRICS.runtime.rule }).length, 1);
});

test('a gap breaks a memory sustain window', async (t) => {
    const { store, processor, stream } = await setup(t, { memory: { enabled: true, threshold: 1, sustainSeconds: 2 } });
    const prog = program(70, { fingerprint: 'b'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    feed(processor, stream.advance(1000).usage([sample(prog, 1000, { rss: MiB })]));
    feed(processor, stream.advance(1000).gap({ reason: 'overrun', scope: 'all' }));
    feed(processor, stream.advance(1000).usage([sample(prog, 3000, { rss: MiB })]));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 0);
    feed(processor, stream.advance(2000).usage([sample(prog, 5000, { rss: MiB })]));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 1);
});

test('CPU and disk rate windows ignore duplicate timestamps and reset on counter regression', async (t) => {
    const { store, processor, stream } = await setup(t, {
        cpu: { enabled: true, threshold: 100, sustainSeconds: 2 },
        diskIo: { enabled: true, threshold: 1, sustainSeconds: 2 },
    });
    const prog = program(80, { fingerprint: 'c'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    const send = (ms, cpu, write) => feed(processor, stream.advance(1000).usage([sample(prog, ms, { cpu, write })]));
    send(1000, 0, 0);
    send(2000, 1, MiB);
    send(2000, 20, 20 * MiB);
    send(3000, 0, 0);
    send(4000, 1, MiB);
    for (const key of ['cpu', 'diskIo']) assert.equal(store.listFindings({ rule: METRICS[key].rule }).length, 0);
    send(5000, 2, 2 * MiB);
    for (const key of ['cpu', 'diskIo']) assert.equal(store.listFindings({ rule: METRICS[key].rule }).length, 1, key);
});

test('disk I/O computes small deltas from counters above the safe integer range', async (t) => {
    const { store, processor, stream } = await setup(t, { diskIo: { enabled: true, threshold: 1, sustainSeconds: 0 } });
    const prog = program(90, { fingerprint: 'd'.repeat(64) });
    const base = 9007199254740993n;
    feed(processor, stream.snapshot([prog]));
    feed(processor, stream.usage([sample(prog, 1000, { read: base, write: base })]));
    feed(processor, stream.advance(1000).usage([sample(prog, 2000, { read: base + BigInt(MiB / 2), write: base + BigInt(MiB / 2) })]));
    const finding = store.listFindings({ rule: METRICS.diskIo.rule })[0];
    assert.equal(finding.facts.value, 1);
});

test('changing a threshold starts a fresh memory sustain window', async (t) => {
    const { store, processor, stream } = await setup(t, { memory: { enabled: true, threshold: 2, sustainSeconds: 2 } });
    const prog = program(100, { fingerprint: 'e'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    feed(processor, stream.advance(1000).usage([sample(prog, 1000, { rss: 3 * MiB })]));
    feed(processor, stream.advance(1000).usage([sample(prog, 2000, { rss: 3 * MiB })]));
    processor.setSettings(normalizeSettings({ resourceAlerts: { memory: { threshold: 1 } } }, processor.settings));
    feed(processor, stream.advance(1000).usage([sample(prog, 3000, { rss: 3 * MiB })]));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 0);
    feed(processor, stream.advance(2000).usage([sample(prog, 5000, { rss: 3 * MiB })]));
    assert.equal(store.listFindings({ rule: METRICS.memory.rule }).length, 1);
});

test('missing and stale rate samples cannot complete a sustained breach', async (t) => {
    const { store, processor, stream } = await setup(t, { cpu: { enabled: true, threshold: 100, sustainSeconds: 2 } });
    const prog = program(110, { fingerprint: 'f'.repeat(64) });
    feed(processor, stream.snapshot([prog]));
    feed(processor, stream.advance(1000).usage([sample(prog, 1000, { cpu: 0 })]));
    feed(processor, stream.advance(1000).usage([sample(prog, 2000, { cpu: 1 })]));
    feed(processor, stream.advance(1000).usage([[prog.pid, prog.start, prog.gen, null, null]]));
    feed(processor, stream.advance(1000).usage([sample(prog, 1500, { cpu: 20 })]));
    assert.equal(store.listFindings({ rule: METRICS.cpu.rule }).length, 0);
});
