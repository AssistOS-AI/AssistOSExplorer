import assert from 'node:assert/strict';
import test from 'node:test';

import { MonitorError } from '../lib/errors.mjs';
import { PRIVATE_PATH, canonicalPolicy, createStreamClient, errorCodeOf, samePolicyLists } from '../lib/streamClient.mjs';
import { createSigner, sleep, startFakeRouter, until } from './fakeRouter.mjs';

const FAST = { initialMs: 10, maxMs: 40, throttledMs: 60, reconnectMs: 5 };
const EPOCH = 'a1b2c3d4e5f60718';
const hello = (extra = {}) => ({ t: 'hello', e: EPOCH, s: 0, at: 1, schema: 1, supported: true, holders: ['AchillesIDE/securityMonitorAgent'], policy: null, intervalMs: 1000, ...extra });
const usage = (s) => ({ t: 'usage', e: EPOCH, s, at: 1000 + s, samples: [] });

function memoryPolicyLog() {
    const sent = new Map();
    let floor = 0;
    return {
        sent,
        floor: () => Math.max(floor, 0, ...sent.keys()),
        raise: (revision) => { floor = Math.max(floor, revision); },
        record: (entry) => { sent.set(entry.revision, entry); },
        lookup: (revision) => sent.get(revision) || null,
    };
}

function harness(t, router, options = {}) {
    const signer = createSigner();
    const policyLog = options.policyLog || memoryPolicyLog();
    const received = [];
    let cursor = options.cursor || null;
    const foreign = [];
    const client = createStreamClient({
        env: router.env,
        signImpl: signer.sign,
        backoff: FAST,
        getPolicy: options.getPolicy || (() => ({ off: ['repo/off'], scanPrivateHome: [] })),
        policyLog,
        getCursor: () => cursor,
        handleBatch: options.handleBatch || (async (items) => {
            for (const item of items) {
                received.push(item);
                if (!item.unnumbered && typeof item.record.s === 'number' && item.record.e) cursor = { epoch: item.record.e, seq: item.record.s };
            }
        }),
        onForeignPolicy: (value) => foreign.push(value),
        ...options.client,
    });
    t.after(() => client.stop());
    return { client, signer, policyLog, received, foreign, get cursor() { return cursor; }, setCursor: (value) => { cursor = value; } };
}

test('every connection posts the switch list first, then opens the stream; each request is signed over its own method, path, query and body', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => {
            if (stream.index === 1) { stream.send(hello(), usage(1), usage(2), usage(3)); setTimeout(() => stream.end(), 20); }
            else stream.send(hello({ s: 3 }));
        },
    });
    const h = harness(t, router);
    h.client.start();
    await until(() => router.streams >= 2, { label: 'second connection' });
    const order = router.requests.map((request) => `${request.method} ${request.query}`);
    assert.deepEqual(order.slice(0, 4), ['POST ', 'GET ?follow=1', 'POST ', `GET ?follow=1&after=${EPOCH}.3`]);
    assert.ok(router.requests.every((request) => request.path === PRIVATE_PATH));
    // The assertion of each request was checked by the fake Router against what it received; none was repeated.
    assert.ok(router.requests.every((request) => request.claims), 'no request was rejected for its assertion');
    assert.equal(new Set(router.requests.map((request) => request.claims.jti)).size, router.requests.length);
    const bodies = router.requests.filter((request) => request.method === 'POST').map((request) => JSON.parse(request.body));
    assert.deepEqual(bodies[0], { action: 'policy', revision: 1, off: ['repo/off'], scanPrivateHome: [] });
    assert.equal(bodies[1].revision, 2, 'a new, larger revision before every open');
});

test('the first hello and the gap that answers the cursor are flagged as unnumbered; later records are not', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => {
            if (stream.index === 1) {
                stream.send(hello({ e: 'ffff0000ffff0000', s: 17 }), { t: 'gap', e: 'ffff0000ffff0000', s: 17, at: 5, from: null, to: 5, reason: 'router-restarted', scope: 'all' },
                    { t: 'snapshot', e: 'ffff0000ffff0000', s: 18, at: 6, asOf: 17, part: 1, parts: 1, programs: [] },
                    { t: 'hello', e: 'ffff0000ffff0000', s: 19, at: 7, ...hello({ policy: { revision: 5, off: [], scanPrivateHome: [] } }) });
            }
        },
    });
    const h = harness(t, router, { cursor: { epoch: EPOCH, seq: 4 } });
    h.client.start();
    await until(() => h.received.length >= 4, { label: 'four records' });
    assert.deepEqual(h.received.map((item) => [item.record.t, item.unnumbered]), [['hello', true], ['gap', true], ['snapshot', false], ['hello', false]]);
    assert.equal(router.requests.find((request) => request.method === 'GET').query, `?follow=1&after=${EPOCH}.4`);
});

test('a gap that is a real numbered record is not flagged, even when it follows the hello directly', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => { stream.send(hello({ s: 9 }), { t: 'gap', e: EPOCH, s: 10, at: 5, from: 1, to: 5, reason: 'overrun', scope: 'all' }); },
    });
    const h = harness(t, router);
    h.client.start();
    await until(() => h.received.length >= 2);
    assert.deepEqual(h.received.map((item) => item.unnumbered), [true, false]);
});

test('a stream that ends is an ordinary disconnect: it reconnects with the committed cursor and keeps the order', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => {
            const from = stream.cursor ? stream.cursor.seq : 0;
            stream.send(hello({ s: from }));
            for (let s = from + 1; s <= from + 3; s += 1) stream.send(usage(s));
            setTimeout(() => stream.end(), 15);
        },
    });
    const h = harness(t, router);
    h.client.start();
    await until(() => h.received.filter((item) => item.record.t === 'usage').length >= 9, { label: 'nine records' });
    const sequence = h.received.filter((item) => item.record.t === 'usage').map((item) => item.record.s);
    assert.deepEqual(sequence.slice(0, 9), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const queries = router.requests.filter((request) => request.method === 'GET').map((request) => request.query);
    assert.equal(queries[0], '?follow=1');
    assert.equal(queries[1], `?follow=1&after=${EPOCH}.3`);
});

test('the previous connection is closed before the next one opens, so the caller\'s cap of open streams is never reached', async (t) => {
    const router = await startFakeRouter(t, {
        maxStreams: 1,
        onStream: (stream) => { stream.send(hello()); setTimeout(() => stream.end(), 10); },
    });
    const h = harness(t, router);
    h.client.start();
    await until(() => router.streams >= 4, { label: 'four connections' });
    assert.ok(router.requests.filter((request) => request.method === 'GET').every((request) => request.claims), 'none was refused');
    assert.equal(h.client.status().lastError, null, 'no 429 was ever answered');
});

test('the three error body shapes and a plain text body are read; each failure is retried with backoff and shown in the status', async (t) => {
    assert.equal(errorCodeOf(400, JSON.stringify({ ok: false, code: 'invalid_policy' })), 'invalid_policy');
    assert.equal(errorCodeOf(400, JSON.stringify({ error: 'WORKSPACE_PROCESSES_REQUEST_INVALID' })), 'WORKSPACE_PROCESSES_REQUEST_INVALID');
    assert.equal(errorCodeOf(403, JSON.stringify({ ok: false, error: 'AGENT_POLICY_DENIED' })), 'AGENT_POLICY_DENIED');
    assert.equal(errorCodeOf(413, JSON.stringify({ ok: false, code: 'request_too_large' })), 'request_too_large');
    assert.equal(errorCodeOf(502, 'Bad Gateway'), 'http_502');
    const codes = [];
    const router = await startFakeRouter(t, { onStream: (stream) => { stream.send(hello(), usage(1)); } });
    const failures = [
        { status: 403, body: { ok: false, error: 'AGENT_POLICY_DENIED' }, state: 'unauthorized' },
        { status: 400, body: { error: 'WORKSPACE_PROCESSES_REQUEST_INVALID' }, state: 'router-error' },
        { status: 503, body: { ok: false, code: 'edge_generation_changed' }, state: 'retrying' },
        { status: 502, body: 'Bad Gateway', state: 'router-error' },
    ];
    const h = harness(t, router, { client: { onState: (state) => codes.push(state.state) } });
    for (const failure of failures) {
        router.nextPostStatus = failure;
        const before = h.client.status().reconnects;
        if (failure === failures[0]) h.client.start();
        await until(() => h.client.status().reconnects > before && h.client.status().lastError, { label: failure.state });
        assert.equal(h.client.status().lastError.status, failure.status);
    }
    await until(() => h.received.length > 0, { label: 'a stream after the failures' });
    assert.ok(codes.includes('unauthorized') && codes.includes('retrying') && codes.includes('router-error'));
});

test('a 429 on the stream waits for the Router\'s own drain time before asking again', async (t) => {
    const router = await startFakeRouter(t, { maxStreams: 0 });
    const h = harness(t, router);
    h.client.start();
    await until(() => router.requests.filter((request) => request.method === 'GET').length >= 1);
    assert.equal(h.client.status().state, 'throttled');
    const first = Date.now();
    await until(() => router.requests.filter((request) => request.method === 'GET').length >= 2);
    assert.ok(Date.now() - first >= FAST.throttledMs - 15, `retried after ${Date.now() - first} ms`);
    assert.equal(h.client.status().lastError.code, 'too_many_streams');
    assert.ok(h.client.status().throttledUntil !== null);
});

test('a partial last line (a drained or destroyed stream) is dropped and replayed through the cursor, never parsed', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => {
            if (stream.index === 1) { stream.send(hello(), usage(1)); stream.raw('{"t":"usage","e":"a1b2c3d4e5f60718","s":2,"at":2,"samp'); setTimeout(() => stream.destroy(), 15); }
            else { stream.send(hello({ s: 1 }), usage(2)); }
        },
    });
    const h = harness(t, router);
    h.client.start();
    await until(() => h.received.some((item) => item.record.s === 2));
    assert.deepEqual(h.received.filter((item) => item.record.t === 'usage').map((item) => item.record.s), [1, 2]);
    assert.equal(h.client.status().badLines, 0);
    assert.equal(router.requests.filter((request) => request.method === 'GET')[1].query, `?follow=1&after=${EPOCH}.1`);
});

test('a malformed complete line is counted and skipped; the stream goes on', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => { stream.send(hello()); stream.raw('not json\n[1,2]\n{"no":"type"}\n'); stream.send(usage(1)); } });
    const h = harness(t, router);
    h.client.start();
    await until(() => h.received.some((item) => item.record.t === 'usage'));
    assert.equal(h.client.status().badLines, 3);
});

test('a slow consumer never stops the reader, and what was read is handed over once, in order', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => { stream.send(hello()); for (let s = 1; s <= 300; s += 1) stream.send(usage(s)); } });
    const seen = [];
    const h = harness(t, router, {
        client: { batchSize: 50 },
        handleBatch: async (items) => { await sleep(20); seen.push(...items.map((item) => item.record.s)); },
    });
    h.client.start();
    await until(() => h.client.status().recordsReceived >= 301, { label: 'everything read' });
    assert.ok(seen.length < 301, 'the reader was ahead of the consumer');
    await until(() => seen.length >= 301, { timeoutMs: 5000, label: 'everything handled' });
    assert.deepEqual(seen.slice(1), Array.from({ length: 300 }, (_, index) => index + 1));
});

test('a batch that fails is tried again until it goes through; nothing after it is handed over first', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => { stream.send(hello(), usage(1), usage(2)); } });
    const handled = [];
    let failures = 2;
    const h = harness(t, router, { handleBatch: async (items) => { if (failures > 0) { failures -= 1; throw new MonitorError('disk_full', 'no space'); } handled.push(...items.map((item) => item.record.t)); } });
    h.client.start();
    await until(() => handled.length === 3, { label: 'the batch' });
    assert.deepEqual(handled, ['hello', 'usage', 'usage']);
    assert.equal(h.client.status().processingError, null);
});

test('a stream that goes silent is dropped and opened again; an unsupported deployment is quiet on purpose', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => { if (stream.index === 1) stream.send(hello()); else stream.send(hello({ supported: false, reason: 'the Router is not running inside a Ploinky Box', e: null, s: 0 })); },
    });
    const h = harness(t, router, { client: { idleTimeoutMs: 80 } });
    h.client.start();
    await until(() => router.streams >= 2, { label: 'reconnect after silence' });
    const streamsThen = router.streams;
    await sleep(300);
    assert.equal(router.streams, streamsThen, 'no more reconnects while the deployment is unsupported');
    const status = h.client.status();
    assert.equal(status.supported, false);
    assert.match(status.unsupportedReason, /not running inside a Ploinky Box/);
    assert.equal(status.connected, true);
});

test('the switch list: a stale revision jumps above the Router\'s; a list that is not ours is reported as foreign', async (t) => {
    const router = await startFakeRouter(t);
    router.policy = { revision: 41, off: ['evil/agent'], scanPrivateHome: [], setBy: 'agent:Other/holder', at: 1 };
    const h = harness(t, router);
    const result = await h.client.publishPolicy();
    assert.equal(result.revision, 42);
    assert.equal(h.foreign.length, 1);
    assert.equal(h.foreign[0].policy.revision, 41);
    assert.deepEqual(h.foreign[0].policy.off, ['evil/agent']);
    assert.deepEqual(router.policy.off, ['repo/off']);
    // A stale answer that shows one of our own lists is not foreign.
    router.policy = { ...router.policy, revision: 60 };
    h.policyLog.record({ revision: 60, off: ['repo/off'], scanPrivateHome: [], at: 1 });
    await h.client.publishPolicy();
    assert.equal(h.foreign.length, 1);
});

test('a refused switch list is an error, and the stream is not opened without it', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => stream.send(hello()) });
    router.nextPostStatus = { status: 400, body: { ok: false, code: 'invalid_policy' } };
    const h = harness(t, router, { getPolicy: () => ({ off: ['repo/off'] }) });
    await assert.rejects(h.client.publishPolicy(), (error) => error.code === 'invalid_policy');
    assert.equal(h.client.status().policy.error, 'invalid_policy');
    const unopened = harness(t, router, { getPolicy: () => ({ off: Array.from({ length: 513 }, (_, index) => `r/a${index}`) }) });
    unopened.client.start();
    await until(() => unopened.client.status().lastError?.code === 'policy_too_large');
    assert.equal(router.requests.filter((request) => request.method === 'GET').length, 0, 'no stream without a list');
});

test('the lists are made canonical the way the Router checks them; the permissive list may be cut, the switch may not', () => {
    assert.deepEqual(canonicalPolicy({ off: ['b/x', 'a/y', 'a/y', 'bad', 'a/b/c', 5, 'ok_1/two.2'], scanPrivateHome: ['z/z', 'x'] }), { off: ['a/y', 'b/x', 'ok_1/two.2'], scanPrivateHome: ['z/z'] });
    assert.equal(canonicalPolicy({ off: [], scanPrivateHome: Array.from({ length: 600 }, (_, index) => `r/a${index}`) }).scanPrivateHome.length, 512);
    assert.throws(() => canonicalPolicy({ off: Array.from({ length: 513 }, (_, index) => `r/a${index}`) }), (error) => error.code === 'policy_too_large');
    assert.equal(samePolicyLists({ off: ['a/b', 'a/b'], scanPrivateHome: [] }, { off: ['a/b'] }), true);
    assert.equal(samePolicyLists({ off: ['a/b'] }, { off: ['a/c'] }), false);
});

test('a change while the stream is open is sent at once with a new revision; two changes in a row do not overlap', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => stream.send(hello()) });
    let off = ['repo/off'];
    const h = harness(t, router, { getPolicy: () => ({ off }) });
    h.client.start();
    await until(() => h.client.status().connected);
    off = ['repo/off', 'repo/two'];
    const [first, second] = await Promise.all([h.client.publishPolicy(), h.client.publishPolicy()]);
    assert.ok(second.revision > first.revision);
    const posts = router.requests.filter((request) => request.method === 'POST').map((request) => JSON.parse(request.body));
    assert.deepEqual(posts.at(-1).off, ['repo/off', 'repo/two']);
    assert.deepEqual(router.policy.off, ['repo/off', 'repo/two']);
});

test('a reader that gets too far ahead of a stuck consumer drops the connection; what was not handled returns through the cursor', async (t) => {
    const router = await startFakeRouter(t, { onStream: (stream) => { stream.send(hello()); for (let s = 1; s <= 50; s += 1) stream.send(usage(s)); } });
    let stuck = true;
    const handled = [];
    const h = harness(t, router, {
        client: { maxQueueRecords: 10, batchSize: 5 },
        handleBatch: async (items) => {
            if (stuck) { stuck = false; await sleep(80); }
            handled.push(...items.map((item) => item.record.s));
        },
    });
    h.client.start();
    await until(() => router.streams >= 2, { label: 'a second connection after the drop' });
    assert.ok(h.client.status().recordsReceived >= 11);
    await until(() => handled.length > 0);
    assert.equal(router.requests.filter((request) => request.method === 'GET')[0].query, '?follow=1');
});

test('a line that never ends is not buffered without limit', async (t) => {
    const router = await startFakeRouter(t, {
        onStream: (stream) => { if (stream.index === 1) { stream.send(hello()); stream.raw('x'.repeat(5000)); } else stream.send(hello()); },
    });
    const h = harness(t, router, { client: { maxLineBytes: 1000 } });
    h.client.start();
    await until(() => router.streams >= 2, { label: 'reconnect after an endless line' });
    assert.equal(h.client.status().badLines, 0);
});
