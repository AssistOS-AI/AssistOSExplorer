import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFeatures } from '../lib/behavior/features.mjs';

const owner = { kind: 'agent', agent: 'repo/agent', container: 'container', instance: 'instance', enableGeneration: '1', imageRef: 'image', imageId: 'sha256:image', canary: false };
const program = (pid, start = pid) => ({ pid, ppid: 0, start, gen: 1, owner, nested: false, origin: 'tree', exe: { location: 'agent-root', fingerprint: { sha256: 'a'.repeat(64) } }, script: { status: 'none' } });
function fixture() {
    const output = []; const resets = []; const identities = [];
    const tracker = createFeatures({ config: () => ({ learningUntil: 0 }), isKnown: () => true, onMinute: (agent, b) => output.push(b), onReset: (agent, reason) => resets.push(reason), onIdentity: (agent, value) => identities.push(value) });
    const send = (record, unnumbered = false) => tracker.observe({ e: 'epoch', ...record }, { now: record.at, unnumbered });
    const snapshot = (at, programs, extra = {}) => send({ t: 'snapshot', at, asOf: at, part: 1, parts: 1, programs, ...extra });
    const sample = (at, rows) => send({ t: 'usage', at, sampledAt: at, samples: rows });
    return { tracker, send, snapshot, sample, output, resets, identities };
}

test('cold snapshot seeds membership; continuous discovery counts once and ticks aggregate', () => {
    const f = fixture();
    f.send({ t: 'hello', at: 0 }, true);
    f.snapshot(1000, [program(1)]);
    f.sample(350000, [[1, 1, 1, 0, 1048576]]);
    f.snapshot(360000, [program(1), program(2)]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[1, 1, 1, i + 1, 1048576], [2, 2, 1, i, 2097152]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find((item) => item.at === 360000);
    assert.equal(b.values.arrivals, 1);
    assert.equal(b.origins.snapshot, 1);
    assert.equal(b.values.processes, 2);
    assert.equal(b.values.rss, 3);
    assert.ok(b.values.cpu > 0);
    assert.equal(f.identities.length, 2);
});

test('v1 metadata uses boot time for CPU and a changed boot requires fresh membership', () => {
    const f = fixture();
    f.send({ t: 'hello', at: 0 }, true);
    f.snapshot(1000, [program(1)]);
    const sample = (i, bootId) => f.sample(350000 + 10000 * i, [[1, 1, 1, i, 1048576,
        { v: 1, bootId, sampledBootMs: 200000 + 5000 * i }]]);
    for (let i = 0; i <= 9; i++) sample(i, '1234567890abcdef');
    f.send({ t: 'other', at: 450000 });
    assert.equal(f.output.find(b => b.at === 360000).values.cpu, 20);
    sample(10, 'fedcba0987654321');
    assert.ok(f.resets.includes('boot-change'));
    assert.equal(f.tracker.status('repo/agent').ready, false);
});

test('rollback restores membership and allows the same arrival to be retried', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.tracker.beginTransaction(); f.send({ t: 'started', at: 360000, program: program(2) }); f.tracker.rollbackTransaction();
    f.send({ t: 'started', at: 360000, program: program(2) });
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[1, 1, 1, i, 1], [2, 2, 1, i, 1]]);
    f.send({ t: 'other', at: 450000 });
    assert.equal(f.output.find((item) => item.at === 360000).origins.started, 1);
});

test('gap and incomplete snapshot cannot establish a live roster', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.send({ t: 'gap', at: 2000, from: 1000, to: 2000, scope: 'repo/agent', reason: 'lost' });
    f.send({ t: 'snapshot', at: 3000, asOf: 3, part: 1, parts: 2, programs: [program(1)] });
    assert.equal(f.tracker.status('repo/agent').ready, false);
    assert.ok(f.resets.includes('coverage-gap'));
});

test('split snapshots must complete and duplicate parts break continuity', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    f.send({ t: 'snapshot', at: 1000, asOf: 1, part: 1, parts: 2, programs: [program(1)] });
    assert.equal(f.identities.length, 0);
    f.send({ t: 'snapshot', at: 1001, asOf: 1, part: 1, parts: 2, programs: [program(1)] });
    f.send({ t: 'snapshot', at: 1002, asOf: 1, part: 2, parts: 2, programs: [program(2)] });
    assert.equal(f.identities.length, 0);
});

test('a known excluded exec sample does not lower or invalidate the primary roster', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const exec = { ...program(2), origin: 'exec' };
    f.snapshot(1000, [program(1), exec]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[1, 1, 1, i, 1048576], [2, 2, 1, i, 10485760]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find((item) => item.at === 360000);
    assert.equal(b.values.processes, 1);
    assert.equal(b.values.rss, 1);
});

test('sample gap above thirty seconds requires a fresh snapshot', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.sample(10000, [[1, 1, 1, 1, 1]]); f.sample(40001, [[1, 1, 1, 2, 1]]);
    assert.ok(f.resets.includes('sample-gap'));
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
});

test('scoped loss preserves other agent and owner transfer resets both scopes', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const otherOwner = { ...owner, agent: 'repo/other', instance: 'other', container: 'other' };
    const other = { ...program(3), owner: otherOwner };
    f.snapshot(1000, [program(1), other]);
    f.send({ t: 'gap', at: 2000, from: 1000, to: 2000, scope: 'repo/agent', reason: 'lost' });
    assert.equal(f.tracker.status('repo/other').state, 'observing');
    f.snapshot(3000, [program(1)], { scope: 'repo/agent' });
    f.send({ t: 'started', at: 4000, program: { ...program(1), owner: otherOwner } });
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
    assert.equal(f.tracker.status('repo/other').state, 'waiting');
    assert.equal(f.resets.filter((r) => r === 'owner-transfer').length, 2);
});

test('reconnect discards roster and ignores records at or before greeting', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.send({ t: 'hello', at: 5000 }, true);
    f.snapshot(5000, [program(1)]);
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
    f.snapshot(5001, [program(1)]);
    assert.equal(f.tracker.status('repo/agent').state, 'observing');
});

test('zero-duration note preserves coverage; duplicate or malformed snapshot members reset it', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.send({ t: 'gap', at: 2000, from: 2000, to: 2000, scope: 'repo/agent', reason: 'file-refusal' });
    assert.equal(f.tracker.status('repo/agent').state, 'observing');
    f.snapshot(3000, [program(1), program(1)]);
    assert.ok(f.resets.includes('duplicate-snapshot-member'));
    f.snapshot(4000, [program(1)]);
    f.snapshot(5000, [{ ...program(1), pid: null }]);
    assert.ok(f.resets.includes('invalid-snapshot-member'));
});

test('invalid numerical samples do not become zero', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    for (const at of [360000, 370000, 380000, 390000, 405000, 415000]) f.sample(at, [[1, 1, 1, null, null]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find((item) => item.at === 360000);
    assert.equal(b.values.processes, 1);
    assert.equal(b.values.cpu, null);
    assert.equal(b.values.rss, null);
});

test('transaction rollback restores CPU baselines and closed bucket', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000].entries()) f.sample(at, [[1, 1, 1, i, 1]]);
    f.tracker.beginTransaction(); f.sample(415000, [[1, 1, 1, 500, 1]]); f.tracker.rollbackTransaction();
    f.sample(415000, [[1, 1, 1, 5, 1]]); f.send({ t: 'other', at: 450000 });
    const b = f.output.find((item) => item.at === 360000);
    assert.ok(b.values.cpu > 0 && b.values.cpu < 20);
});

test('file blocker retains numerical coverage while unexplained degradation invalidates it', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[1, 1, 1, i, 1048576]]);
    f.send({ t: 'gap', at: 416000, from: 416000, to: 416000, reason: 'degraded', scope: 'all', detail: 'file coverage blocked: unverified mount' });
    f.sample(435000, [[1, 1, 1, 6, 1048576]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find((item) => item.at === 360000);
    assert.equal(b.values.rss, 1); assert.ok(b.reasons.includes('file-coverage-blocked'));
    for (const [i, at] of [460000, 470000, 480000, 490000, 505000, 515000].entries()) f.sample(at, [[1, 1, 1, i + 6, 1048576]]);
    f.send({ t: 'gap', at: 516000, from: 516000, to: 516000, reason: 'degraded', scope: 'repo/agent', detail: 'unexplained' });
    f.send({ t: 'other', at: 570000 });
    const next = f.output.find((item) => item.at === 480000);
    assert.ok(next.reasons.includes('coverage-degraded')); assert.equal(next.values.rss, null);
});

test('withheld file proof keeps the numbers of its agent and says nothing about another one', () => {
    for (const [scope, marked] of [['repo/agent', true], ['repo/other', false]]) {
        const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
        for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[1, 1, 1, i, 1048576]]);
        f.send({ t: 'gap', at: 416000, from: 416000, to: 416000, reason: 'degraded', scope, detail: 'file proof withheld' });
        f.sample(435000, [[1, 1, 1, 6, 1048576]]);
        f.send({ t: 'other', at: 450000 });
        const b = f.output.find((item) => item.at === 360000);
        assert.equal(b.values.rss, 1, scope); assert.equal(b.reasons.includes('file-coverage-blocked'), marked, scope);
        assert.equal(b.reasons.includes('coverage-degraded'), false, scope);
    }
});

test('discard silently clears active and partial snapshot state', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.send({ t: 'snapshot', at: 2000, asOf: 2, part: 1, parts: 2, scope: 'repo/agent', programs: [program(1)] });
    f.tracker.discard('repo/agent');
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
    assert.deepEqual(f.resets, []);
    f.send({ t: 'snapshot', at: 2001, asOf: 2, part: 2, parts: 2, scope: 'repo/agent', programs: [program(2)] });
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
});

test('departed owner transfer resets both scopes and rollback restores tombstones', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const otherOwner = { ...owner, agent: 'repo/other', instance: 'other', container: 'other' };
    f.snapshot(1000, [program(1), { ...program(3), owner: otherOwner }]);
    f.tracker.beginTransaction(); f.send({ t: 'exited', at: 2000, id: program(1) }); f.tracker.rollbackTransaction();
    f.send({ t: 'exited', at: 2001, id: program(1) });
    f.send({ t: 'started', at: 2002, program: { ...program(1), gen: 2, owner: otherOwner } });
    assert.equal(f.tracker.status('repo/agent').state, 'waiting');
    assert.equal(f.tracker.status('repo/other').state, 'waiting');
    assert.equal(f.resets.filter(r => r === 'owner-transfer').length, 2);
    const third = { ...owner, agent: 'repo/third', instance: 'third', container: 'third' };
    f.snapshot(3000, [{ ...program(1), gen: 2, owner: otherOwner }, { ...program(4), owner: third }]);
    assert.equal(f.tracker.status('repo/other').state, 'observing');
    assert.equal(f.tracker.status('repo/third').state, 'observing');
});

test('changed arguments retain executable fingerprint for subsequent relationship evidence', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const parent = program(2); f.snapshot(1000, [parent]);
    f.send({ t: 'changed', what: 'arguments', at: 360000, program: { ...parent, exe: { location: 'agent-root' } } });
    const child = { ...program(3), ppid: 2 };
    f.send({ t: 'started', at: 360001, program: child });
    for (const [i, at] of [361000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[2, 2, 1, i, 1], [3, 3, 1, i, 1]]);
    f.send({ t: 'other', at: 450000 });
    assert.equal(f.output.find(b => b.at === 360000).resolved, 1);
});

test('one partial sample does not invalidate the remaining covered minute', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1), program(2)]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) {
        const rows = [[1, 1, 1, i, 1048576], [2, 2, 1, i, 1048576]];
        f.sample(at, i === 2 ? rows.slice(0, 1) : rows);
    }
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find(item => item.at === 360000);
    assert.equal(b.values.arrivals, 0); assert.equal(b.values.processes, 2); assert.equal(b.values.rss, 2);
    assert.ok(b.reasons.includes('roster-mismatch'));
});

test('historical scoped loss leaves the current tracker intact', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(1)]);
    f.tracker.observe({ e: 'epoch', t: 'gap', at: 5000, from: 1000, to: 2000, scope: 'repo/agent', reason: 'lost' }, { now: 5000, ignoreLossFor: new Set(['repo/agent']) });
    assert.equal(f.tracker.status('repo/agent').state, 'observing');
});

test('warm seed uses the eligible snapshot roster in its own usable minute', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const parent = program(2); const child = { ...program(3), ppid: 2 };
    f.snapshot(1000, [parent, child]);
    f.snapshot(360000, [parent, child]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) f.sample(at, [[2, 2, 1, i, 1], [3, 3, 1, i, 1]]);
    f.send({ t: 'exited', at: 420000, id: child });
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find(item => item.at === 360000);
    assert.equal(b.edges.length, 1); assert.equal(b.edges[0].seed, true); assert.equal(b.resolved, 1);
});

test('an unusable snapshot minute does not consume warm seeding', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const parent = program(2); const child = { ...program(3), ppid: 2 };
    f.snapshot(1000, [parent, child]); f.snapshot(360000, [parent, child]);
    f.send({ t: 'other', at: 450000 });
    assert.equal(f.output.find(b => b.at === 360000).values.arrivals, null);
    f.snapshot(480000, [parent, child]);
    for (const [i, at] of [480000, 490000, 500000, 510000, 525000, 535000].entries()) f.sample(at, [[2, 2, 1, i, 1], [3, 3, 1, i, 1]]);
    f.send({ t: 'other', at: 570000 });
    const b = f.output.find(item => item.at === 480000);
    assert.equal(b.edges.length, 1); assert.equal(b.edges[0].seed, true); assert.equal(b.resolved, 1);
});

test('file blocker for one peer limits file coverage for every observed agent', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const otherOwner = { ...owner, agent: 'repo/other', instance: 'other', container: 'other' };
    f.snapshot(1000, [program(1), { ...program(3), owner: otherOwner }]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000, 415000].entries()) {
        f.sample(at, [[1, 1, 1, i, 1]]); f.sample(at, [[3, 3, 1, i, 1]]);
    }
    f.send({ t: 'gap', at: 416000, from: 416000, to: 416000, reason: 'degraded', scope: 'repo/agent', detail: 'file coverage blocked: peer' });
    f.send({ t: 'other', at: 450000 });
    const rows = f.output.filter(item => item.at === 360000);
    assert.equal(rows.length, 2); assert.ok(rows.every(item => item.reasons.includes('file-coverage-blocked') && item.values.processes === 1));
});

test('same generation script change records the new file without reusing the old proof', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true);
    const p = { ...program(2), script: { status: 'found', path: '/old', location: 'agent-root', fingerprint: { sha256: 'b'.repeat(64) } } };
    f.snapshot(1000, [p]);
    for (const [i, at] of [360000, 370000, 380000, 390000, 405000].entries()) f.sample(at, [[2, 2, 1, i, 1]]);
    f.send({ t: 'changed', what: 'arguments', at: 410000, program: { ...p, script: { status: 'found', path: '/new', location: 'agent-root' } } });
    f.sample(415000, [[2, 2, 1, 6, 1]]); f.send({ t: 'other', at: 450000 });
    const b = f.output.find(item => item.at === 360000);
    assert.equal(b.unresolved, 1); assert.equal(b.limited, true); assert.ok(b.hashes.includes('b'.repeat(64)));
});

test('a same-generation executable metadata refresh preserves the hash and continuity', () => {
    const f = fixture(); f.send({ t: 'hello', at: 0 }, true); f.snapshot(1000, [program(2)]);
    f.send({ t: 'changed', what: 'executable', at: 2000, program: { ...program(2), exe: { location: 'agent-root' } } });
    assert.deepEqual(f.resets, []);
    for (let i = 0; i < 6; i++) f.sample(361000 + i * 10000, [[2, 2, 1, i, 1]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find(item => item.at === 360000);
    assert.equal(b.values.arrivals, 0);
    assert.equal(b.unresolved, 0);
    assert.ok(b.hashes.includes('a'.repeat(64)));
});

test('overlapping open minutes seed a stable relationship only once', () => {
    const f = fixture();
    f.send({ t: 'hello', at: 0 }, true);
    const list = [program(2), { ...program(3), ppid: 2 }];
    f.snapshot(1000, list);
    for (let i = 0; i < 12; i++) {
        const at = 361000 + i * 10000;
        if (i % 6 === 0) f.snapshot(at, list);
        f.sample(at, [[2, 2, 1, i, 1], [3, 3, 1, i, 1]]);
    }
    f.send({ t: 'other', at: 510000 });
    const minutes = f.output.filter(b => b.at >= 360000);
    assert.deepEqual(minutes.map(b => b.resolved), [1, 0]);
    assert.deepEqual(minutes.map(b => b.values.arrivals), [0, 0]);
});

test('replacement cancels pending links but the prior hash still contributes to trust', () => {
    for (const via of ['exec', 'snapshot']) {
        const f = fixture();
        f.send({ t: 'hello', at: 0 }, true);
        const parent = program(2);
        f.snapshot(1000, [parent]);
        const child = { ...program(3), ppid: 2, exe: { location: 'agent-root' } };
        f.send({ t: 'started', at: 360000, program: child });
        const next = { ...program(3), gen: 2, ppid: 2 };
        if (via === 'snapshot') f.snapshot(361000, [parent, next]);
        else f.send({ t: 'changed', at: 361000, what: 'executable', program: next });
        f.send({ t: 'fingerprint', at: 362000, which: 'exe', id: child, sha256: 'c'.repeat(64) });
        for (let i = 0; i < 6; i++) f.sample(363000 + 10000 * i, [[2, 2, 1, i, 1], [3, 3, 2, i, 1]]);
        f.send({ t: 'other', at: 450000 });
        const b = f.output.find(item => item.at === 360000);
        assert.equal(b.resolved, 1, via);
        assert.ok(b.hashes.includes('c'.repeat(64)), via);
        assert.equal(b.limited, false, via);
    }
});

test('one executable proof covers the same generation across an inline argument change', () => {
    const f = fixture();
    f.send({ t: 'hello', at: 0 }, true);
    f.snapshot(1000, [program(2)]);
    const child = { ...program(3), exe: { location: 'agent-root' } };
    f.send({ t: 'started', at: 360001, program: child });
    f.send({ t: 'changed', at: 360002, what: 'arguments', program: { ...child, script: { status: 'inline' } } });
    f.send({ t: 'fingerprint', at: 360003, which: 'exe', id: child, sha256: 'c'.repeat(64) });
    for (let i = 0; i < 6; i++) f.sample(361000 + i * 10000, [[2, 2, 1, i, 1], [3, 3, 1, i, 1]]);
    f.send({ t: 'other', at: 450000 });
    const b = f.output.find(item => item.at === 360000);
    assert.equal(b.values.arrivals, 1);
    assert.equal(b.unresolved, 0);
    assert.equal(b.limited, false);
});

test('overlapping snapshot retains its own warm roster when the earlier minute fails', () => {
    const f = fixture();
    f.send({ t: 'hello', at: 0 }, true);
    const list = [program(2), { ...program(3), ppid: 2 }];
    f.snapshot(1000, list);
    f.snapshot(360000, list);
    f.send({ t: 'gap', at: 360001, from: 360001, to: 360001, reason: 'degraded', scope: 'repo/agent' });
    for (let i = 0; i < 12; i++) {
        const at = 361000 + i * 10000;
        if (i === 6) f.snapshot(at, list);
        if (i === 8) f.send({ t: 'exited', at: at - 1, id: list[1] });
        f.sample(at, i < 8 ? [[2, 2, 1, i, 1], [3, 3, 1, i, 1]] : [[2, 2, 1, i, 1]]);
    }
    f.send({ t: 'other', at: 510000 });
    const good = f.output.find(item => item.at === 420000);
    assert.equal(good.values.arrivals, 0);
    assert.equal(good.resolved, 1);
    assert.equal(good.edges[0].seed, true);
});

test('overlapping warm snapshot cannot steal a late hash from the previous arrival minute', () => {
    for (const invalid of [false, true]) {
        const f = fixture();
        f.send({ t: 'hello', at: 0 }, true);
        const parent = program(2);
        const child = { ...program(3), ppid: 2, exe: { location: 'agent-root' } };
        f.snapshot(1000, [parent]);
        f.snapshot(360000, [parent]);
        if (invalid) f.send({ t: 'gap', at: 360001, from: 360001, to: 360001, reason: 'degraded', scope: 'repo/agent' });
        for (let i = 0; i < 6; i++) f.sample(361000 + i * 10000, [[2, 2, 1, i, 1]]);
        f.send({ t: 'started', at: 415000, program: child });
        f.snapshot(420000, [parent, child]);
        f.send({ t: 'fingerprint', at: 420001, which: 'exe', id: child, sha256: 'b'.repeat(64) });
        for (let i = 0; i < 6; i++) f.sample(421000 + i * 10000, [[2, 2, 1, 6 + i, 1], [3, 3, 1, i, 1]]);
        f.send({ t: 'other', at: 510000 });
        const valid = f.output.filter(b => b.at >= 360000 && b.values.arrivals != null);
        assert.equal(valid[0].resolved, 1);
        assert.equal(valid[0].edges[0].seed, invalid);
        assert.equal(valid[0].values.arrivals, invalid ? 0 : 1);
        assert.equal(valid.flatMap(b => b.edges).length, 1);
    }
});

test('late live records break continuity instead of turning a buffered arrival into zero', () => {
    for (const delay of [29000, 30000, 31000, -1]) {
        const f = fixture();
        f.send({ t: 'hello', at: 0 }, true);
        f.snapshot(1000, [program(1)]);
        f.sample(361000, [[1, 1, 1, 1, 1]]);
        for (const record of [{ t: 'started', program: program(2) }, { t: 'exited', id: program(2) }]) {
            f.tracker.observe({ e: 'epoch', at: 365000, ...record }, { now: 365000 + delay });
        }
        for (let i = 1; i < 6; i++) f.sample(361000 + i * 10000, [[1, 1, 1, 1 + i, 1]]);
        f.send({ t: 'other', at: 450000 });
        const bucket = f.output.find(item => item.at === 360000);
        if (delay < 0 || delay > 30000) {
            assert.equal(bucket, undefined);
            assert.ok(f.resets.includes('record-time-loss'));
            assert.equal(f.tracker.status('repo/agent').state, 'waiting');
        } else {
            assert.equal(bucket.values.arrivals, 1);
            assert.deepEqual(f.resets, []);
        }
    }
});
