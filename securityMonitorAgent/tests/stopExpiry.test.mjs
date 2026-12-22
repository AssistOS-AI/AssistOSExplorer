// A stop that was recorded and whose outcome never came stops waiting after STOP_PENDING_MS (DS005 "Stop button"): what the
// agent does later is not evidence about that request.
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import * as processorModule from '../lib/processor.mjs';
import { AGENT, SHA, openCore } from './coreRig.mjs';
import { program } from './streamRecords.mjs';

const { STOP_PENDING_MS } = processorModule;
const app = (pid, instance = 'inst-1') => program(pid, { agent: AGENT, name: 'app', exe: '/usr/bin/app', fingerprint: SHA('e'), signals: { overLimit: true }, ownerExtra: { instance } });

async function pressed(t) {
    const w = await openCore(t);
    w.feed(w.stream.snapshot([app(10)]));
    const [{ id }] = w.of('cmdline-over-limit');
    const { requestId } = await w.update(id, 'stop_requested');
    w.stopOf = () => w.core.store.getFinding(id).stop;
    w.answer = (outcome) => w.update(id, 'stop_outcome', { requestId, outcome });
    return { w, id, requestId };
}

test('the wait is longer than Ploinky\'s own disable can take', () => {
    // Ploinky cli/utils/agents.js DISABLE_BUSY_WAIT_MS and cli/sandbox/networkLifecycle.js NETWORK_LOCK_WAIT_MS.
    assert.ok(STOP_PENDING_MS > 10 * 60_000 + 60_000);
});

for (const outcome of [null, 'no_answer']) {
    test(`a stop with outcome ${outcome} expires: a later exit is not "disabled" and the next start raises nothing`, async (t) => {
        const { w, id, requestId } = await pressed(t);
        if (outcome) await w.answer(outcome);
        w.feed(w.stream.advance(5 * 86_400_000).exited(app(10)));
        assert.deepEqual([w.stopOf().outcome, w.stopOf().observed, w.stopOf().expiredAt], [outcome, undefined, w.stream.at]);
        w.feed(w.stream.advance(1000).started(app(20, 'inst-2')), w.stream.snapshot([app(20, 'inst-2')]));
        assert.equal(w.of('disabled-agent-running').length, 0);
        assert.deepEqual(w.core.store.listAudit({ action: 'finding.stop_expired' }).map((row) => [row.subject, row.actor.id, row.detail]),
            [[id, 'internal:monitor', { agent: AGENT, requestId, outcome }]]);
        assert.equal(w.core.store.listAudit({ action: 'finding.stop_observed' }).length, 0);
        assert.equal(normalizeFinding(await w.get(id)).stop.expiredAt, w.stopOf().expiredAt, 'the page can say so');
    });
}

test('any record past the limit expires it, once, and a core restart keeps it expired', async (t) => {
    const { w } = await pressed(t);
    w.feed(w.stream.advance(STOP_PENDING_MS).usage([]));
    assert.equal(w.stopOf().expiredAt, undefined, 'the limit itself is still in time');
    w.feed(w.stream.advance(1).usage([]));
    const at = w.stream.at;
    assert.equal(w.stopOf().expiredAt, at);
    await w.restart();
    w.feed(w.stream.advance(1000).snapshot([]));
    assert.deepEqual([w.stopOf().outcome, w.stopOf().expiredAt, w.core.store.listAudit({ action: 'finding.stop_expired' }).length], [null, at, 1]);
});

test('a stop that the stream settles in time is still disabled, and its return is still reported', async (t) => {
    const { w } = await pressed(t);
    w.feed(w.stream.advance(STOP_PENDING_MS - 1000).exited(app(10)));
    assert.deepEqual([w.stopOf().outcome, w.stopOf().observed], ['disabled', 'no-programs']);
    w.feed(w.stream.advance(5000).started(app(20, 'inst-2')));
    assert.equal(w.of('disabled-agent-running').length, 1);
});

test('Ploinky\'s own late answer still counts after the wait has expired', async (t) => {
    const { w } = await pressed(t);
    w.feed(w.stream.advance(STOP_PENDING_MS + 1000).usage([]));
    assert.equal((await w.answer('disabled')).applied, true);
    assert.equal(w.stopOf().outcome, 'disabled');
    w.feed(w.stream.advance(120_000).snapshot([app(20, 'inst-2')]));
    assert.equal(w.of('disabled-agent-running').length, 1);
});

test('a new request after an expired one waits on its own', async (t) => {
    const { w, id } = await pressed(t);
    w.feed(w.stream.advance(STOP_PENDING_MS + 1000).usage([]));
    await w.update(id, 'stop_requested');
    assert.equal(w.stopOf().expiredAt, undefined);
    w.feed(w.stream.advance(1000).exited(app(10)));
    assert.equal(w.stopOf().outcome, 'disabled');
});
