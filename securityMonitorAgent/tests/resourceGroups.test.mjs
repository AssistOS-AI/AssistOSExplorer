// Resource alerts are one finding per agent, program and metric (DS004 "Configurable process alerts"): the count is the number
// of processes that crossed the limit, and the newest one is shown.
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT, SHA, openCore } from './coreRig.mjs';
import { createStream, program } from './streamRecords.mjs';

const MiB = 1024 * 1024;
const usage = (prog, ms, { rss = 500 * MiB, age = 5, boot = '1234567890abcdef' } = {}) => [prog.pid, prog.start, prog.gen, 1, rss, { v: 1, bootId: boot, sampledBootMs: ms, ageSeconds: age }];
const worker = (pid, extra = {}) => program(pid, { agent: AGENT, name: 'worker', exe: '/usr/bin/worker', fingerprint: SHA('c'), ...extra });

async function setup(t, alerts = { memory: { enabled: true, threshold: 100, sustainSeconds: 0 } }) {
    const w = await openCore(t);
    await w.call('security_monitor_settings_update', { resourceAlerts: alerts });
    w.learned();
    return w;
}

test('a crash loop is one open finding with a count and the newest process', async (t) => {
    const w = await setup(t);
    for (let index = 0; index < 200; index += 1) {
        const prog = worker(1000 + index);
        w.feed(w.stream.advance(10_000).started(prog), w.stream.usage([usage(prog, index * 10_000 + 1000, { rss: (200 + index) * MiB })]), w.stream.exited(prog));
    }
    const findings = w.of('resource-memory');
    assert.equal(findings.length, 1);
    assert.deepEqual([findings[0].count, findings[0].program.pid, findings[0].facts.value, findings[0].lastAt], [200, 1199, 399, w.stream.at]);
    assert.equal((await w.openCounts()).high, 1);
});

test('another program, another metric and another agent have their own finding', async (t) => {
    const w = await setup(t, { memory: { enabled: true, threshold: 100, sustainSeconds: 0 }, runtime: { enabled: true, threshold: 1 } });
    const progs = [worker(10), worker(11, { exe: '/usr/bin/other' }), worker(12, { agent: 'AchillesIDE/gitAgent' }),
        worker(13, { script: { status: 'found', path: '/code/a.js', location: 'code', fingerprint: { sha256: SHA('1'), bytes: 1 } } })];
    w.feed(...progs.map((prog) => w.stream.started(prog)), w.stream.advance(1000).usage(progs.map((prog) => usage(prog, 1000, { age: 60 }))));
    assert.deepEqual([w.of('resource-memory').length, w.of('resource-runtime').length], [4, 4]);
});

test('processes judged with and without a fingerprint are one program', async (t) => {
    const w = await setup(t);
    const early = worker(10, { fingerprint: undefined });
    w.feed(w.stream.started(early), w.stream.usage([usage(early, 1000)]), w.stream.advance(500).fingerprint(early, 'exe', SHA('c')));
    const late = worker(11);
    w.feed(w.stream.advance(1000).started(late), w.stream.usage([usage(late, 3000)]));
    assert.deepEqual(w.of('resource-memory').map((finding) => [finding.count, finding.program.pid]), [[2, 11]]);
});

test('a core restart counts no running process twice, with several of them over the limit', async (t) => {
    const w = await setup(t);
    const both = [worker(10), worker(11)];
    w.feed(...both.map((prog) => w.stream.started(prog)), w.stream.usage(both.map((prog) => usage(prog, 1000))));
    const [{ id }] = w.of('resource-memory');
    assert.equal((await w.get(id)).count, 2);
    await w.update(id, 'dismiss');
    await w.restart();
    // The exec generation is assigned anew by a restarted Router and is not part of the process.
    const again = both.map((prog) => ({ ...prog, gen: 4 }));
    w.feed(w.stream.advance(1000).snapshot(again), w.stream.usage(again.map((prog) => usage(prog, 2000))));
    assert.deepEqual([(await w.get(id)).count, (await w.get(id)).status, (await w.get(id)).program.pid], [2, 'dismissed', 11]);
    // The same process id with another start time, or after another boot, is another process.
    const reused = { ...worker(10), start: 999 };
    w.feed(w.stream.advance(1000).started(reused), w.stream.usage([usage(reused, 3000)]));
    assert.equal((await w.get(id)).count, 3);
    w.feed(w.stream.advance(1000).usage([usage(reused, 100, { boot: 'fedcba0987654321' })]));
    assert.equal((await w.get(id)).count, 4);
});

test('any number of processes over the limit is counted once, whatever restarts', async (t) => {
    const w = await setup(t);
    const all = Array.from({ length: 40 }, (_, index) => worker(1000 + index));
    const sample = (ms) => w.stream.usage(all.map((prog) => usage(prog, ms)));
    w.feed(w.stream.snapshot(all), sample(1000));
    const [{ id }] = w.of('resource-memory');
    for (let round = 0; round < 3; round += 1) {
        await w.restart();
        w.feed(w.stream.advance(1000).snapshot(all), sample(2000 + round * 1000));
        assert.equal((await w.get(id)).count, 40, `restart ${round}`);
    }
    // Switched off and on: the programs are the same.
    await w.call('security_monitor_agent_monitoring_set', { agent: AGENT, enabled: false });
    w.feed(w.stream.advance(1000).snapshot([]));
    await w.call('security_monitor_agent_monitoring_set', { agent: AGENT, enabled: true });
    w.feed(w.stream.advance(1000).snapshot(all), sample(9000));
    assert.equal((await w.get(id)).count, 40);
    // What is kept to know them goes with the processes: one by its exit, the others because a complete snapshot lacks them.
    const kept = () => Number(w.core.store.db.prepare('SELECT COUNT(*) AS n FROM resource_processes').get().n);
    assert.equal(kept(), 40);
    w.feed(w.stream.advance(1000).exited(all[0]));
    assert.equal(kept(), 39);
    w.feed(w.stream.advance(1000).snapshot(all.slice(10)));
    assert.equal(kept(), 30);
});

// A process that started `age` seconds before its sample.
const cross = (w, pid, age) => {
    const prog = worker(pid);
    w.feed(w.stream.advance(1000).started(prog), w.stream.usage([usage(prog, pid * 1000, { age })]));
};
for (const [action, status] of [['acknowledge', 'acknowledged'], ['dismiss', 'dismissed']]) {
    test(`a group that is ${status} opens again for a process that started after the closing, and not for an older one`, async (t) => {
        const w = await setup(t);
        cross(w, 10, 1);
        const [{ id }] = w.of('resource-memory');
        w.stream.advance(60_000); w.clock.set(w.stream.at);
        await w.update(id, action);
        cross(w, 11, 30);
        assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count, (await w.get(id)).program.pid], [status, 2, 11], 'it was running when the finding was closed');
        w.stream.advance(60_000);
        cross(w, 12, 5);
        assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count, (await w.get(id)).program.pid], ['open', 3, 12]);
        assert.deepEqual(w.reopens().map((row) => [row.detail.reason, row.detail.from]), [['new-process', status]]);
        // Closed again, a core restart brings back only processes that were running.
        w.clock.set(w.stream.at + 10_000); w.stream.set(w.clock.now());
        await w.update(id, action);
        await w.restart();
        const all = [10, 11, 12].map((pid) => worker(pid));
        w.feed(w.stream.advance(1000).snapshot(all), w.stream.usage(all.map((prog) => usage(prog, 200_000, { age: 60 }))));
        assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count], [status, 3]);
    });
}

test('a false positive stays closed for later processes, and opens again when the severity rises', async (t) => {
    const w = await setup(t, { memory: { enabled: true, threshold: 100, sustainSeconds: 0, severity: 'medium' } });
    cross(w, 10, 1);
    const [{ id }] = w.of('resource-memory');
    await w.update(id, 'false_positive');
    w.stream.advance(60_000);
    cross(w, 11, 5);
    assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count, (await w.get(id)).program.pid], ['false_positive', 2, 11]);
    await w.call('security_monitor_settings_update', { resourceAlerts: { memory: { severity: 'high' } } });
    cross(w, 12, 5);
    assert.deepEqual([(await w.get(id)).status, (await w.get(id)).severity, (await w.get(id)).count], ['open', 'high', 3]);
    assert.equal(w.reopens()[0].detail.reason, 'severity-raised');
});

test('samples without a boot id: a Router restart renames nothing, counts nothing and opens nothing; a later start still does', async (t) => {
    const w = await setup(t);
    const both = [worker(10), worker(11)];
    const legacy = (progs) => progs.map((prog) => [prog.pid, prog.start, prog.gen, 1, 500 * MiB]);
    w.feed(...both.map((prog) => w.stream.started(prog)), w.stream.usage(legacy(both)));
    const [{ id }] = w.of('resource-memory');
    w.clock.set(w.stream.at + 1000); w.stream.set(w.clock.now());
    await w.update(id, 'dismiss');
    // Another Router process: another epoch, other generations; first the running core, then a restarted one.
    let restarted;
    for (const epoch of ['1'.repeat(16), '2'.repeat(16)]) {
        restarted = createStream({ epoch, at: w.stream.at + 5000 });
        const again = both.map((prog) => ({ ...prog, gen: 7 }));
        w.feed(restarted.firstHello(), restarted.snapshot(again), restarted.usage(legacy(again)));
        assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count, w.of('resource-memory').length], ['dismissed', 2, 1], epoch);
        await w.restart();
    }
    // An updated Router that sends the boot id names the same processes.
    w.feed(restarted.advance(5000).snapshot(both), restarted.usage(both.map((prog) => usage(prog, 90_000, { age: 3600 }))));
    assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count], ['dismissed', 2]);
    const later = worker(12);
    w.feed(restarted.advance(5000).started(later), restarted.usage(legacy([later])));
    assert.deepEqual([(await w.get(id)).status, (await w.get(id)).count], ['open', 3]);
});

test('per-process findings stored under an epoch keep their process quiet after the Router restarts', async (t) => {
    const w = await setup(t);
    const old = worker(10);
    const { owner, ...stored } = old;
    const legacy = w.core.store.upsertFinding({ agent: AGENT, rule: 'resource-memory', key: `process:${'a'.repeat(16)}:10:100`, severity: 'high', title: 'T', program: stored, owner, at: w.stream.at });
    await w.update(legacy.id, 'dismiss');
    w.feed(w.stream.advance(1000).snapshot([old]), w.stream.usage([[old.pid, old.start, old.gen, 1, 500 * MiB]]));
    assert.deepEqual(w.of('resource-memory').map((finding) => finding.status), ['dismissed']);
});

test('a process the earlier version already reported is not reported again after the upgrade; the next one opens the group', async (t) => {
    const w = await setup(t);
    const old = worker(10);
    const { owner, ...stored } = old;
    const legacy = w.core.store.upsertFinding({ agent: AGENT, rule: 'resource-memory', key: 'process:1234567890abcdef:10:100', severity: 'high', title: 'T', program: stored, owner, at: w.stream.at });
    await w.update(legacy.id, 'dismiss');
    w.feed(w.stream.advance(1000).snapshot([old]), w.stream.usage([usage(old, 1000)]));
    assert.deepEqual(w.of('resource-memory').map((finding) => [finding.id, finding.status, finding.count]), [[legacy.id, 'dismissed', 1]]);
    const next = worker(11);
    w.feed(w.stream.advance(1000).started(next), w.stream.usage([usage(next, 2000)]));
    assert.deepEqual(w.of('resource-memory').map((finding) => [finding.status, finding.program.pid]).sort(), [['dismissed', 10], ['open', 11]]);
});
