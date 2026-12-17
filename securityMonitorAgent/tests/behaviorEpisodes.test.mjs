import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../lib/store.mjs';
import { createEpisodes, EPISODE_MIGRATIONS } from '../lib/behavior/episodes.mjs';

const minute = 60_000;
test('sustained deviations form one durable finding, recover only with valid evidence', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const emitted = [];
    const episodes = createEpisodes({ store, emit: event => emitted.push(event) });
    const observation = { agent: 'repo/agent', owner: { instance: 'x' }, revision: 1, profileKey: 'profile', metrics: { cpu: { median: 1, mad: 0, p99: 2, upper: 10 } }, alert: true };
    const feed = (i, cpu) => store.transaction(() => episodes.observe({ ...observation, at: i * minute, values: { cpu } }));
    feed(1, 11); feed(2, 11); assert.equal(emitted.length, 0); feed(3, 11);
    for (let i = 4; i < 20; i++) feed(i, 20);
    assert.equal(emitted.length, 1);
    const ep = episodes.summary(observation.agent).active;
    assert.equal(store.getFinding(ep.findingId).facts.metrics[0].peak, 20);
    feed(20, 1); feed(21, 1); feed(22, 1);
    assert.equal(episodes.detail(observation.agent, ep.episodeId).state, 'recovered');
    feed(23, 20); feed(24, 20); feed(25, 20);
    assert.equal(emitted.length, 1);
    assert.equal(episodes.summary(observation.agent).suppressed, 1);
    store.close();
});

test('interruptions and rollback cannot create or recover an episode; four agents correlate', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const metrics = { cpu: { median: 1, mad: 0, p99: 2, upper: 10 } };
    const obs = (agent, i, cpu = 20) => episodes.observe({ agent, owner: { instance: agent }, revision: 1, profileKey: 'p', metrics, at: i * minute, values: { cpu }, alert: true });
    assert.throws(() => store.transaction(() => { obs('a', 1); throw Error('rollback'); }));
    for (let i = 1; i <= 3; i++) for (const agent of ['a', 'b', 'c', 'd']) store.transaction(() => obs(agent, i));
    const ep = episodes.summary('a').active;
    assert.equal(episodes.detail('a', ep.episodeId).concurrent[0].members.length, 4);
    store.transaction(() => episodes.interrupt('a', 4 * minute, 'gap'));
    assert.equal(episodes.detail('a', ep.episodeId).state, 'interrupted');
    assert.equal(episodes.detail('b', ep.episodeId), null);
    store.close();
});

test('behavior opinion reserves shared and behavior budgets and rejects stale results', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion, buildModelInput } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const metrics = { cpu: { median: 1, mad: 0, p99: 2, upper: 10 } };
    for (let i = 1; i <= 3; i++) store.transaction(() => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics, values: { cpu: 20 }, novel: [{ parent: 'secret', child: 'secret2', count: 4 }], alert: true, autoOpinion: true }));
    const ep = episodes.summary('a').active;
    let allowed = true, finish;
    const processor = { settings: { ai: { dailyBudget: 20 } }, behavior: { episodes, allowOpinion: () => allowed } };
    const target = { robotId: 'robot', codingAgent: 'claude', model: 'model' };
    const calls = [];
    const makeAi = () => createAiOpinion({ now: () => 10 * minute, dailyBudget: 20, callModel: async input => { calls.push(input); return await new Promise(resolve => { finish = resolve; }); } });
    const service = createBehaviorOpinion({ store, processor, now: () => 10 * minute, getTarget: () => target, makeAi });
    const waiting = service.request(ep.findingId, { automatic: true });
    assert.equal(store.aiCallsOn('1970-01-01'), 1);
    assert.equal((await service.request(ep.findingId, { automatic: true })).ok, false);
    allowed = false;
    finish('{"risk":"high","explanation":"Review this."}');
    assert.equal((await waiting).ok, false);
    assert.equal(store.getFinding(ep.findingId).severity, 'medium');
    allowed = true;
    assert.equal((await service.request(ep.findingId, { automatic: true })).ok, false);
    assert.equal(calls.length, 1);
    assert.equal(JSON.stringify(buildModelInput(store.getFinding(ep.findingId))).includes('secret'), false);
    store.close();
});

test('automatic behavior allowance stays within the shared daily budget', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const processor = { settings: { ai: { dailyBudget: 30 } }, behavior: { episodes, allowOpinion: () => true } };
    const target = { robotId: 'robot', codingAgent: 'claude', model: 'model' };
    let calls = 0;
    const service = createBehaviorOpinion({ store, processor, now: () => 10 * minute, getTarget: () => target,
        makeAi: () => createAiOpinion({ callModel: async () => { calls++; return '{"risk":"low","explanation":"Review."}'; } }) });
    const ids = [];
    for (const agent of ['a', 'b', 'c', 'd']) {
        for (let i = 1; i <= 3; i++) store.transaction(() => episodes.observe({ agent, owner: { instance: agent }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, novel: [{ parent: 'a', child: 'b', count: 1 }], alert: true, autoOpinion: true }));
        ids.push(episodes.summary(agent).active.findingId);
    }
    for (const id of ids) await service.request(id, { automatic: true });
    assert.equal(calls, 3);
    assert.equal(store.aiCallsOn('1970-01-01'), 3);
    store.close();
});

test('automatic limit is two per agent, and zero budget sends nothing', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const processor = { settings: { ai: { dailyBudget: 100 } }, behavior: { episodes, allowOpinion: () => true } };
    const target = { robotId: 'robot', codingAgent: 'claude', model: 'model' };
    let calls = 0;
    const service = createBehaviorOpinion({ store, processor, now: () => 120 * minute, getTarget: () => target, makeAi: () => createAiOpinion({ callModel: async () => { calls++; return '{"risk":"low","explanation":"Review."}'; } }) });
    for (const start of [1, 35, 69]) {
        for (let i = 0; i < 3; i++) store.transaction(() => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: (start + i) * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, novel: [{ parent: 'a', child: 'b', count: 1 }], alert: true, autoOpinion: true }));
        const ep = episodes.summary('a').active;
        await service.request(ep.findingId, { automatic: true });
        store.transaction(() => episodes.interrupt('a', (start + 3) * minute, 'test'));
    }
    assert.equal(calls, 2);
    assert.equal(store.aiCallsOn('1970-01-01'), 2);
    processor.settings.ai.dailyBudget = 0;
    for (let i = 0; i < 3; i++) store.transaction(() => episodes.observe({ agent: 'b', owner: { instance: 'b' }, revision: 1, profileKey: 'p', at: (105 + i) * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, novel: [{ parent: 'a', child: 'b', count: 1 }], alert: true, autoOpinion: true }));
    assert.equal((await service.request(episodes.summary('b').active.findingId, { automatic: true })).ok, false);
    assert.equal(calls, 2);
    store.close();
});

test('related IDs require the same verified instance and aggregate stops are refused', async () => {
    const { findingUpdate } = await import('../lib/ops/findings.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const owner = { kind: 'agent', agent: 'a', container: 'c', instance: 'i', enableGeneration: 1 };
    const good = store.upsertFinding({ agent: 'a', rule: 'R1', key: 'one', severity: 'high', title: 'one', owner, at: 2 * minute });
    store.upsertFinding({ agent: 'a', rule: 'R1', key: 'two', severity: 'high', title: 'two', owner: { ...owner, instance: 'other' }, at: 2 * minute });
    for (let i = 1; i <= 3; i++) store.transaction(() => episodes.observe({ agent: 'a', owner, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, alert: true }));
    const ep = episodes.summary('a').active;
    assert.deepEqual(ep.relatedFindingIds, [good.id]);
    assert.throws(() => findingUpdate({ id: ep.findingId, action: 'stop_requested' }, { store, now: () => 4 * minute, identity: () => ({ id: 'admin', name: 'admin' }) }), error => error.code === 'stop_not_allowed');
    store.close();
});

test('behavior cancellation aborts the adapter and prevents a late write', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 3; i++) store.transaction(() => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, novel: [{ parent: 'a', child: 'b', count: 1 }], alert: true, autoOpinion: true }));
    const id = episodes.summary('a').active.findingId;
    const processor = { settings: { ai: { dailyBudget: 20 } }, behavior: { episodes, allowOpinion: () => true } };
    let signal;
    const service = createBehaviorOpinion({ store, processor, now: () => 10 * minute, getTarget: () => ({ robotId: 'robot', codingAgent: 'claude', model: 'model' }),
        makeAi: parentSignal => createAiOpinion({ signal: parentSignal, callModel: async input => { signal = input.signal; return await new Promise(() => {}); } }) });
    const running = service.request(id, { automatic: true });
    service.cancel('a');
    assert.equal(signal.aborted, true);
    assert.equal((await running).ok, false);
    assert.equal(store.getFinding(id).ai, null);
    assert.equal(store.aiCallsOn('1970-01-01'), 1);
    store.close();
});

test('cooldown and rolling daily caps use the finding publication minute, preserving the initial trigger', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    function spike(agent, publication) {
        for (const offset of [-2, -1, 0, 1, 2, 3]) {
            store.transaction(() => episodes.observe({ agent, owner: { instance: agent }, revision: 1, profileKey: 'p',
                at: (publication + offset) * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: offset <= 0 ? 20 : 2 }, alert: true }));
        }
        return episodes.summary(agent).recent[0];
    }
    for (const elapsed of [28, 29, 30]) {
        const name = 'case' + elapsed;
        assert.equal(spike(name, 3).metrics[0].trigger, 20);
        assert.equal(Boolean(spike(name, 3 + elapsed).findingId), elapsed === 30);
    }
    for (const elapsed of [1439, 1440]) {
        const name = 'daily' + elapsed;
        for (let i = 0; i < 6; i++) assert.ok(spike(name, 3 + i * 31).findingId);
        assert.equal(Boolean(spike(name, 3 + elapsed).findingId), elapsed === 1440);
    }
    store.close();
});

test('a queued opinion cannot spend a call on an expired relationship, even while the peak remains visible', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const service = createBehaviorOpinion({ store, processor: { behavior: { episodes, allowOpinion: () => true } },
        getTarget: () => ({}), now: () => 10 * minute, makeAi: () => assert.fail('Unexpected automatic call') });
    const feed = i => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p',
        at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 },
        novel: i === 3 ? [{ parent: 'a', child: 'b', count: 3 }] : [], alert: true, autoOpinion: true });
    for (let i = 1; i <= 3; i++) feed(i);
    const id = episodes.summary('a').active.findingId;
    assert.ok(service.eligible(id, true));
    for (let i = 4; i <= 10; i++) feed(i);
    assert.equal(store.getFinding(id).facts.relationships.length, 1);
    assert.equal(service.eligible(id, true), null);
    assert.equal((await service.request(id, { automatic: true })).ok, false);
    assert.equal(store.aiCallsOn('1970-01-01'), 0);
    store.close();
});

test('partial metric loss preserves the episode and late gaps invalidate only overlapping history', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const feed = (i, values) => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 }, rss: { upper: 10 } }, values, alert: true });
    for (let i = 1; i <= 3; i++) feed(i, { cpu: 20, rss: 20 });
    const first = episodes.summary('a').active;
    for (let i = 4; i <= 45; i++) feed(i, { cpu: 20 });
    assert.equal(episodes.summary('a').active.episodeId, first.episodeId);
    assert.equal(episodes.summary('a').suppressed, 0);
    for (let i = 46; i <= 48; i++) feed(i, { cpu: 1, rss: 1 });
    assert.equal(episodes.detail('a', first.episodeId).state, 'recovered');
    for (let i = 49; i <= 51; i++) feed(i, { cpu: 20, rss: 20 });
    const next = episodes.summary('a').active;
    episodes.contradiction('a', 48 * minute + 1, 48 * minute + 5, 52 * minute);
    assert.equal(episodes.detail('a', first.episodeId).state, 'interrupted');
    assert.equal(store.getFinding(first.findingId).facts.reason, 'late-contradiction');
    assert.equal(episodes.summary('a').active.episodeId, next.episodeId);
    store.close();
});

test('concurrent response caps member references across the whole timeline', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 8; i++) for (let a = 0; a < 9; a++) episodes.observe({ agent: String(a), owner: { instance: String(a) }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, alert: true });
    const ep = episodes.summary('0').active;
    const detail = episodes.detail('0', ep.episodeId);
    assert.equal(detail.concurrent.reduce((n, point) => n + point.members.length, 0), 32);
    assert.equal(detail.concurrentTruncated, true);
    assert.equal(detail.concurrent[0].eligible, 9);
    store.close();
});

test('manual review accepts recovered evidence while automatic admission stays strict', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 6; i++) episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: i <= 3 ? 20 : 1 }, alert: true });
    const id = episodes.summary('a').recent[0].findingId;
    let audits = 0;
    const service = createBehaviorOpinion({ store, processor: { settings: { ai: { dailyBudget: 10 } }, behavior: { episodes, allowOpinion: () => false } }, now: () => 10 * minute, getTarget: () => ({ robotId: 'robot', codingAgent: 'claude', model: 'model' }), audit: () => audits++, makeAi: () => createAiOpinion({ callModel: async () => '{"risk":"low","explanation":"Review."}' }) });
    store.db.prepare("UPDATE findings SET status = 'acknowledged' WHERE id = ?").run(id);
    assert.equal(service.eligible(id, true), null);
    assert.equal((await service.request(id)).ok, true);
    assert.equal(store.getFinding(id).status, 'acknowledged');
    assert.equal(audits, 1);
    assert.equal(store.aiCallsOn('1970-01-01'), 1);
    store.close();
});

test('historical contradiction updates finding and preserves later active episode', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const feed = (i, cpu) => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu }, alert: true });
    for (let i = 1; i <= 6; i++) feed(i, i <= 3 ? 20 : 1);
    const old = episodes.summary('a').recent[0];
    for (let i = 7; i <= 9; i++) feed(i, 20);
    const active = episodes.summary('a').active;
    episodes.contradiction('a', 6 * minute + 1, 6 * minute + 100, 10 * minute);
    assert.equal(episodes.detail('a', old.episodeId).reviewRequired, true);
    assert.equal(store.getFinding(old.findingId).facts.state, 'interrupted');
    assert.equal(store.getFinding(old.findingId).facts.reviewRequired, true);
    assert.equal(episodes.summary('a').active.episodeId, active.episodeId);
    store.close();
});

test('relationship refreshes retain one newest count per pair', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 6; i++) episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, novel: [{ parent: 'p', child: 'c', count: i + 2 }], alert: true });
    assert.deepEqual(episodes.summary('a').active.relationships, [{ parent: 'p', child: 'c', count: 8 }]);
    store.close();
});

test('behavior high returns already_high only with released behavior opinion gate', async () => {
    const { aiOpinionRequest } = await import('../lib/ops/ai.mjs');
    const finding = { id: '1', rule: 'behavior-anomaly', severity: 'high' };
    const ctx = { getFinding: async () => finding, behaviorOpinionRequest: () => assert.fail('must not call') };
    assert.equal((await aiOpinionRequest({ id: '1' }, ctx)).already_high, true);
    assert.equal((await aiOpinionRequest({ id: '1' }, { ...ctx, behaviorOpinionRequest: null })).unavailable, 'invalid-finding');
});

test('manual review remains available after switching to shadow', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 3; i++) episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p', at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 }, alert: true });
    const id = episodes.summary('a').active.findingId;
    episodes.interrupt('a', 4 * minute, 'shadow');
    const service = createBehaviorOpinion({ store, processor: { settings: { ai: { dailyBudget: 10 } }, behavior: { episodes, allowOpinion: () => false } }, now: () => 10 * minute, getTarget: () => ({ robotId: 'robot', codingAgent: 'claude', model: 'model' }), makeAi: () => createAiOpinion({ callModel: async () => '{"risk":"low","explanation":"Review."}' }) });
    assert.equal(service.eligible(id, true), null);
    assert.equal((await service.request(id)).ok, true);
    store.close();
});

test('normal episode growth preserves an eligible pending opinion without spending twice', async () => {
    const { createBehaviorOpinion } = await import('../lib/behavior/opinion.mjs');
    const { createAiOpinion } = await import('../lib/aiOpinion.mjs');
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    const feed = i => episodes.observe({ agent: 'a', owner: { instance: 'i' }, revision: 1, profileKey: 'p',
        at: i * minute, metrics: { cpu: { upper: 10 } }, values: { cpu: 20 + i },
        novel: [{ parent: 'a', child: 'b', count: 3 }], alert: true, autoOpinion: true });
    for (let i = 1; i <= 3; i++) feed(i);
    const id = episodes.summary('a').active.findingId;
    let finish;
    const service = createBehaviorOpinion({ store, now: () => 10 * minute,
        processor: { settings: { ai: { dailyBudget: 20 } }, behavior: { episodes, allowOpinion: () => true } },
        getTarget: () => ({ robotId: 'robot', codingAgent: 'claude', model: 'model' }),
        makeAi: () => createAiOpinion({ callModel: () => new Promise(resolve => { finish = resolve; }) }) });
    const pending = service.request(id, { automatic: true });
    feed(4);
    finish('{"risk":"high","explanation":"Review."}');
    assert.equal((await pending).ok, true);
    assert.equal(store.getFinding(id).severity, 'high');
    assert.equal(store.getFinding(id).facts.metrics[0].peak, 24);
    assert.equal(store.aiCallsOn('1970-01-01'), 1);
    store.close();
});

test('exactly 32 concurrent members fit without a false truncation warning', () => {
    const store = openStore({ path: ':memory:', migrations: EPISODE_MIGRATIONS });
    const episodes = createEpisodes({ store });
    for (let i = 1; i <= 3; i++) for (let j = 0; j < 32; j++) episodes.observe({ agent: String(j),
        owner: { instance: String(j) }, revision: 1, profileKey: 'p', at: i * minute,
        metrics: { cpu: { upper: 10 } }, values: { cpu: 20 } });
    const detail = episodes.detail('0', episodes.summary('0').active.episodeId);
    assert.equal(detail.concurrent[0].members.length, 32);
    assert.equal(detail.concurrentTruncated, false);
    store.close();
});
