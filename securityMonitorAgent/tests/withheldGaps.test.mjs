// The Router repeats "file proof withheld" for an agent every 30 seconds while it lasts: one entry per episode is kept.
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT, openCore } from './coreRig.mjs';

const OTHER = 'AchillesIDE/explorer';
const gap = (at, scope, detail = 'file proof withheld') => ({ t: 'gap', e: 'a1b2c3d4e5f60718', at, from: at, to: at, reason: 'degraded', scope, detail });

test('a repeated note of withheld file proof extends one entry per agent, and other gaps stay visible', async (t) => {
    const w = await openCore(t);
    const start = w.clock.now();
    w.feed(gap(start, 'all', 'unexplained'));
    for (let beat = 0; beat <= 200; beat += 1) w.feed(gap(start + beat * 30_000, AGENT), gap(start + beat * 30_000 + 5, OTHER));
    const { gaps } = (await w.call('security_monitor_status_get')).status.coverage;
    assert.deepEqual(gaps.map((entry) => [entry.scope, entry.reason, entry.from - start, entry.to - start]).sort(), [
        [OTHER, 'degraded', 5, 200 * 30_000 + 5], [AGENT, 'degraded', 0, 200 * 30_000], ['all', 'degraded', 0, 0],
    ].sort());
    await w.restart();
    w.feed(gap(start + 201 * 30_000, AGENT));
    assert.equal(w.core.store.countGaps(), 3, 'also after a restart');
});

test('a new episode, another cause and a late repeat are entries of their own', async (t) => {
    const w = await openCore(t);
    const start = w.clock.now();
    w.feed(gap(start, AGENT), gap(start + 30_000, AGENT));
    w.feed(gap(start + 10 * 60_000, AGENT));
    w.feed(gap(start + 10 * 60_000 + 1, AGENT, 'container discovery timed out'), gap(start + 10 * 60_000 + 2, AGENT, 'container discovery timed out'));
    assert.deepEqual(w.core.store.listGaps({}).map((entry) => [entry.detail, entry.to - entry.from]).reverse(), [
        ['file proof withheld', 30_000], ['file proof withheld', 0], ['container discovery timed out', 0], ['container discovery timed out', 0],
    ]);
});
