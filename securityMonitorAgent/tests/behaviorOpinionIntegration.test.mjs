import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { actorForIpc } from '../lib/admin.mjs';
import { startCore } from '../server/core.mjs';
import { createHistory } from '../lib/behavior/profiles.mjs';
import { createEdges } from '../lib/behavior/featureEdges.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';
import { catalog, target } from './robotFixtures.mjs';
import { until } from './fakeRouter.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({
    tool: 'security_monitor_status_get', sub: 'user:42', actor: { kind: 'user', id: 'user:42', roles: ['admin'] },
    usr: { id: '42', username: 'operator', roles: ['admin'] },
})));
const agent = 'Test/work';
const day = '2026-10-10';

async function setup(t) {
    const clock = createClock(Date.parse(day));
    const stream = createStream({ at: clock.now() });
    const calls = [];
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    const core = await startCore({ env: { SECURITY_MONITOR_DATA_ROOT: await tempDir(t) }, now: clock.now, startStream: false, timers: false,
        behaviorRelease: { alerts: true, ai: true },
        aiAdapters: { ...catalog, callModel: async ({ prompt, signal }) => {
            calls.push({ prompt, signal });
            await wait;
            return JSON.stringify({ risk: 'medium', explanation: 'Investigate.' });
        } },
    });
    t.after(async () => { release(); await core.stop(); });
    const call = (op, args) => core.dispatch({ op, args, actor: admin });
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 20 } });
    const parent = program(5, { agent, fingerprint: 'a'.repeat(64) });
    const feed = (...records) => core.processor.processBatch(asItems(records));
    const policy = { revision: 1, off: [], scanPrivateHome: [] };
    core.store.recordPolicySent({ ...policy, at: clock.now() });
    core.processor.processBatch(asItems([stream.firstHello({ policy })], { firstUnnumbered: true }));
    clock.advance(1);
    stream.advance(1);
    const child = { ...program(6, { agent, exe: '/usr/bin/child', name: 'child', fingerprint: 'b'.repeat(64) }), ppid: 5 };
    feed(stream.snapshot([parent, { ...child, ppid: 1 }]));
    core.processor.agents.update(agent, { learningUntil: 0 });
    const history = createHistory(core.store);
    // Stand in for a reviewed reference, without changing production controls or calling any real model.
    const row = history.load(agent);
    row.active = 'approved';
    row.mode = 'alert';
    row.revision = 3;
    row.features = ['cpu', 'relationships'];
    row.autoOpinion = true;
    const base = { ...parent.owner, schema: 1, id: row.active, state: 'sealed', digest: 'c'.repeat(64), sealedAt: clock.now(),
        expiresAt: clock.now() + 86400000, metrics: { cpu: { ready: true, upper: 25 } }, relationships: { ready: true } };
    const links = createEdges({ isKnown: () => true });
    links.observe(agent, new Map([['5:50:1', parent], ['6:60:1', child]]), child, clock.now());
    const pair = links.take(agent, clock.now()).edges[0];
    core.store.db.prepare('INSERT INTO behavior_pairs VALUES(?,?,?,100)').run(base.id, pair.child, pair.parent);
    history.saveProfile(base);
    history.save(row);
    core.processor.behavior.afterChange(agent);
    feed(stream.snapshot([parent]));
    for (let i = 1; i <= 42; i++) {
        clock.advance(10_000);
        stream.advance(10_000);
        feed(stream.usage([[5, 50, 1, i, 1024]]));
    }
    const episodes = core.processor.behavior.episodes;
    const fire = () => {
        for (let i = 0; i < 3; i++) {
            const observed = { ...child, pid: 100 + i, start: 1000 + i };
            feed(stream.started(observed), stream.exited(observed));
        }
        for (let i = 1; i <= 22; i++) {
            clock.advance(10_000);
            stream.advance(10_000);
            feed(stream.usage([[5, 50, 1, 42 + i * 5, 1024]]));
        }
        assert.equal(core.processor.status().errors, 0);
        assert.equal(episodes.summary(agent).active?.relationships[0]?.count, 3);
        return episodes.summary(agent).active.findingId;
    };
    return { core, call, calls, release, fire, parent, clock, stream, child, feed, episodes };
}

test('a pending manual opinion for a related finding keeps the automatic behavior review out of the queue', async t => {
    const { core, calls, call, release, parent, clock, fire } = await setup(t);
    const ordinary = core.store.upsertFinding({ agent, rule: 'new-program', key: 'p', severity: 'medium', title: 'Program',
        owner: parent.owner, at: clock.now(), program: parent });
    const manual = call('security_monitor_ai_opinion_request', { id: '0' + ordinary.id });
    await until(() => calls.length === 1);
    const id = fire();
    assert.ok(core.store.getFinding(id).facts.relatedFindingIds.includes(ordinary.id));
    assert.equal(calls.length, 1);
    assert.equal(core.store.aiCallsOn(day), 1);
    release();
    assert.ok((await manual).ok);
    await core.aiIdle();
    assert.equal(core.store.getFinding(id).ai, null);
    assert.equal(calls.length, 1);
});

test('one automatic episode call is charged only once and a target change discards the reply', async t => {
    const { core, calls, call, release, fire } = await setup(t);
    const id = fire();
    await until(() => calls.length === 1);
    assert.match(calls[0].prompt, /relationshipNoveltyCounts/);
    assert.doesNotMatch(calls[0].prompt, /[a-f0-9]{64}|\/usr\/bin|commandLine/);
    assert.equal((await call('security_monitor_ai_opinion_request', { id })).ok, false);
    assert.equal(core.store.aiCallsOn(day), 1);
    await call('security_monitor_settings_update', { ai: { model: null } });
    assert.equal(calls[0].signal.aborted, true);
    release();
    await core.aiIdle();
    assert.equal(core.store.getFinding(id).ai, null);
});


test('continuous recurring relationship refresh corroborates one automatic episode', async t => {
    const { core, calls, release, stream, child, clock, feed, episodes } = await setup(t);
    release();
    let used = 42;
    for (let m = 1; m <= 8; m++) {
        for (let j = 0; j < 2; j++) {
            const observed = { ...child, pid: 100 + m * 2 + j, start: 1000 + m * 2 + j };
            feed(stream.started(observed), stream.exited(observed));
        }
        for (let i = 0; i < 6; i++) {
            clock.advance(10_000); stream.advance(10_000);
            used += m >= 5 ? 5 : 1;
            feed(stream.usage([[5, 50, 1, used, 1024]]));
        }
    }
    await core.aiIdle();
    const ep = episodes.summary(agent).active;
    assert.equal(core.processor.status().errors, 0);
    assert.equal(ep.corroborated, true);
    assert.equal(ep.relationships.length, 1);
    assert.ok(ep.relationships[0].count >= 3);
    assert.equal(calls.length, 1);
});

test('three distinct snapshot-only children cannot corroborate a real numerical episode', async t => {
    const { core, calls, release, stream, parent, child, clock, feed, episodes } = await setup(t);
    release();
    let used = 42;
    for (let m = 1; m <= 5; m++) {
        const p = { ...child, pid: 100 + m, start: 1000 + m };
        feed(stream.snapshot([parent, p]));
        for (let i = 0; i < 6; i++) {
            clock.advance(10_000);
            stream.advance(10_000);
            used += 5;
            feed(stream.usage([[5, 50, 1, used, 1024], [p.pid, p.start, 1, i, 1024]]));
        }
    }
    await core.aiIdle();
    const ep = episodes.summary(agent).active;
    assert.equal(core.processor.status().errors, 0);
    assert.ok(ep.findingId);
    assert.equal(ep.corroborated, false);
    assert.deepEqual(ep.relationships, []);
    assert.equal(calls.length, 0);
});
