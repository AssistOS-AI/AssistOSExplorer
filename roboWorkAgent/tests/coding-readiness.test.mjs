import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodingReadiness, prepareCodingEnvironment } from '../server/coding-readiness.mjs';
import { TOOL_SESSION_CHECK_MS } from '../server/constants.mjs';

const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));

test('startup waits for robot restoration, all coding tools and ALA while probes stay read-only', async () => {
    const migration = deferred(), home = deferred(), tools = deferred(), ala = deferred();
    const calls = [];
    const readiness = createCodingReadiness({ prepare: () => prepareCodingEnvironment({
        migrationReady: migration.promise, migration: { status: () => ({ state: 'complete' }) },
        robots: { status: async () => ({ robots: [{ id: 'robot' }] }),
            require: async () => ({ name: 'Robot', codingAgents: ['vibe'] }),
            ensure: async input => { calls.push(['home', input]); await home.promise; } },
        toolCache: { prepareShellTools: async (...args) => { calls.push(['tools', ...args]); await tools.promise; } },
        runtimeBundle: { prepareAla: async () => { calls.push(['ala']); await ala.promise; } },
    }) });
    assert.equal(readiness.read().ready, false);
    assert.deepEqual(calls, []);
    const pending = readiness.start();
    assert.equal(readiness.start(), pending);
    await tick(); assert.deepEqual(calls, []);
    migration.resolve(); await tick();
    assert.equal(calls.length, 1);
    assert.equal(readiness.read().ready, false);
    home.resolve(); await tick();
    assert.deepEqual(calls[1], ['tools', undefined, { maxAgeMs: TOOL_SESSION_CHECK_MS }]);
    assert.deepEqual(calls[2], ['ala']);
    tools.resolve(); await tick(); assert.equal(readiness.read().ready, false);
    ala.resolve(); await pending;
    assert.deepEqual(readiness.read(), { ok: true, ready: true, phase: 'ready' });
    readiness.close(); assert.equal(readiness.read().ready, false);
});

test('failed preparation stays unavailable and retries once without exposing the failure', async () => {
    let attempts = 0, retry;
    const readiness = createCodingReadiness({
        prepare: async () => { if (++attempts === 1) throw new Error('private credential'); },
        schedule: (callback, ms) => { assert.equal(ms, 30000); retry = callback; return 7; },
        cancel: () => assert.fail('completed retry should not be cancelled'),
    });
    await readiness.start();
    assert.deepEqual(readiness.read(), { ok: true, ready: false, phase: 'failed' });
    readiness.read(); readiness.read(); assert.equal(attempts, 1);
    retry(); await tick();
    assert.equal(readiness.read().ready, true); assert.equal(attempts, 2);
    readiness.close();
});

test('shutdown cancels retries and prevents late readiness', async () => {
    const pending = deferred();
    const readiness = createCodingReadiness({ prepare: () => pending.promise });
    const work = readiness.start(); readiness.close(); pending.resolve(); await work;
    assert.equal(readiness.read().ready, false);
    let cancelled;
    const failed = createCodingReadiness({ prepare: async () => { throw new Error('failed'); },
        schedule: () => 8, cancel: id => { cancelled = id; } });
    await failed.start(); failed.close(); assert.equal(cancelled, 8);
});

test('missing robots and unfinished migration cannot report a prepared coding environment', async () => {
    for (const records of [[], [{ id: 'robot' }]]) {
        await assert.rejects(prepareCodingEnvironment({ migrationReady: Promise.resolve(),
            migration: { status: () => ({ state: 'failed' }) }, robots: { status: async () => ({ robots: records }) },
            toolCache: { prepareShellTools: () => assert.fail('not ready') },
            runtimeBundle: { prepareAla: () => assert.fail('not ready') },
        }), /pending/);
    }
});
