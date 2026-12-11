import test from 'node:test';
import assert from 'node:assert/strict';
import { readCodingSessionsReadiness, createCodingSessionsReadinessMonitor } from '../../services/infrastructure/codingSessionsReadiness.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('readiness requires explicit success and identifies authorization denial', async () => {
    assert.equal((await readCodingSessionsReadiness({ fetchImpl: async () => ({ ok: false, status: 403 }) })).denied, true);
    assert.equal((await readCodingSessionsReadiness({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, ready: true }) }) })).ready, true);
});

test('closing and reopening shares one pending read and only the current subscriber publishes', async () => {
    let resolve, reads = 0, signal, next, cancelled = 0;
    const changes = [];
    const monitor = createCodingSessionsReadinessMonitor({
        read: options => { reads++; signal = options.signal; return new Promise(done => { resolve = done; }); },
        schedule: fn => { next = fn; return 7; }, cancel: () => { cancelled++; },
    });
    const detach1 = monitor.watch(value => changes.push(['old', value.ready]));
    detach1();
    const detach2 = monitor.watch(value => changes.push(['new', value.ready]));
    assert.equal(reads, 1);
    assert.equal(signal.aborted, false);
    resolve({ ready: true });
    await tick();
    assert.deepEqual(changes, [['new', true]]);
    detach2();
    assert.equal(cancelled, 1);
    await next();
    assert.equal(reads, 1);
    monitor.dispose();
});

test('authorization loss, denial and disposal prevent stale publication and further reads', async () => {
    let allowed = true, resolve, signal, reads = 0, changes = 0, scheduled = 0;
    const monitor = createCodingSessionsReadinessMonitor({ allowed: () => allowed,
        read: options => { reads++; signal = options.signal; return new Promise(done => { resolve = done; }); },
        schedule: () => { scheduled++; }, cancel: () => {},
    });
    monitor.watch(() => changes++);
    allowed = false;
    resolve({ ready: true });
    await tick();
    assert.equal(changes, 0); assert.equal(scheduled, 0);
    assert.equal((await monitor.read()).ready, false); assert.equal(reads, 1);
    allowed = true;
    const pending = monitor.read();
    monitor.dispose();
    assert.equal(signal.aborted, true);
    resolve({ ready: true });
    assert.equal((await pending).ready, false);
    assert.equal((await monitor.read()).ready, false); assert.equal(reads, 2);
    const denied = createCodingSessionsReadinessMonitor({ read: async () => ({ ready: false, denied: true }),
        schedule: () => { scheduled++; }, cancel: () => {} });
    denied.watch(() => changes++);
    await tick();
    assert.equal(scheduled, 0); assert.equal(changes, 0);
    denied.dispose();
});
