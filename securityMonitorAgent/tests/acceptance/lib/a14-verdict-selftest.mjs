import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { knownSleep, storageBytes, workload, loopFindings } from './a14-verdict.mjs';

const sha = 'a'.repeat(64);
const agent = 'fixture/strictAgent';
const parent = (pid) => ({ pid, start: pid * 10, gen: 1, owner: { agent }, origin: 'tree', cmd: { text: `sh -c loop a14run` } });
const child = (pid, ppid) => ({ pid, start: pid * 10, gen: 1, ppid, owner: { agent }, origin: 'tree', exe: { path: '/usr/bin/sleep' } });
const record = (at, program) => ({ t: 'started', at, program });
const records = [record(1000, parent(1)), record(1000, parent(2)), record(2000, child(3, 1)), record(2000, child(4, 2)), record(9000, child(5, 1)), record(9000, child(6, 2)), { t: 'exited', at: 11000, id: { pid: 1, start: 10, gen: 1 } }, { t: 'exited', at: 11000, id: { pid: 2, start: 20, gen: 1 } }];
test('requires a valid exact normal-list fingerprint and nonempty database metadata', () => {
    assert.equal(knownSleep([{ exePath: '/usr/bin/sleep', exeSha256: sha }], '/usr/bin/sleep', sha), true);
    assert.equal(knownSleep([{ exePath: '/usr/bin/sleep' }], '/usr/bin/sleep', sha), false);
    assert.equal(knownSleep([{ exePath: '/usr/bin/sleep', exeSha256: 'bad' }], '/usr/bin/sleep', 'bad'), false);
    assert.throws(() => storageBytes(''));
    assert.throws(() => storageBytes('0 0'));
    assert.equal(storageBytes('100 20'), 120);
});
test('requires both unique loop parents and children early and late', () => {
    assert.equal(workload(records, agent, 'a14run', '/usr/bin/sleep', 1000, 10).problem, undefined);
    assert.ok(workload(records.filter(r => r.program?.ppid !== 2), agent, 'a14run', '/usr/bin/sleep', 1000, 10).problem);
    assert.ok(workload(records.filter(r => r.at < 9000), agent, 'a14run', '/usr/bin/sleep', 1000, 10).problem);
});
test('matches changed findings by observed identity, including without a fingerprint', () => {
    const result = workload(records, agent, 'a14run', '/usr/bin/sleep', 1000, 10);
    const f = { id: 'f', agent, firstAt: 2000, count: 1, program: child(3, 1) };
    assert.equal(loopFindings([f], result, agent, 1000, new Map()).length, 1);
    assert.equal(loopFindings([{ ...f, program: child(30, 50) }], result, agent, 1000, new Map()).length, 0);
    assert.equal(loopFindings([{ ...f, program: child(30, 50) }], result, agent, 1000, new Map(), '/usr/bin/sleep').length, 1);
    assert.equal(loopFindings([{ ...f, firstAt: 0, lastAt: 3000, count: 2, program: child(30, 50) }], result, agent, 1000, new Map([['f', 1]]), '/usr/bin/sleep').length, 1);
    assert.equal(loopFindings([{ ...f, firstAt: 0, lastAt: 0, count: 1 }], result, agent, 1000, new Map([['f', 1]]), '/usr/bin/sleep').length, 0);
});
test('requires both exact parent exits near the requested end, rejecting 75% cutoff', () => {
    const base = 100000;
    const seconds = 600;
    const start = [record(base, parent(1)), record(base, parent(2)), record(base + 1000, child(3, 1)), record(base + 1000, child(4, 2))];
    const exit = (at, pid) => ({ t: 'exited', at, id: { pid, start: pid * 10, gen: 1 } });
    const nearEnd = [record(base + 598000, child(5, 1)), record(base + 598000, child(6, 2))];
    const valid = [...start, ...nearEnd, exit(base + 600000, 1), exit(base + 600000, 2)];
    assert.equal(workload(valid, agent, 'a14run', '/usr/bin/sleep', base, seconds).problem, undefined);
    const cutoff = [...start, record(base + 450000, child(5, 1)), record(base + 450000, child(6, 2)), exit(base + 450000, 1), exit(base + 450000, 2)];
    assert.ok(workload(cutoff, agent, 'a14run', '/usr/bin/sleep', base, seconds).problem);
    const secondEarly = [...start, ...nearEnd, exit(base + 600000, 1), exit(base + 450000, 2)];
    assert.ok(workload(secondEarly, agent, 'a14run', '/usr/bin/sleep', base, seconds).problem);
    assert.ok(workload(valid.filter(r => !(r.t === 'exited' && r.id.pid === 2)), agent, 'a14run', '/usr/bin/sleep', base, seconds).problem);
});
