import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { startCore } from '../server/core.mjs';
import { actorForIpc } from '../lib/admin.mjs';
import { createHistory } from '../lib/behavior/profiles.mjs';
import { measure, summarize } from '../lib/behavior/score.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const get = 'security_monitor_behavior_profile_get';
const update = 'security_monitor_behavior_profile_update';
const agent = 'Test/work';
const first = Date.UTC(2026, 9, 10);
const minute = 60_000;
const sha = 'a'.repeat(64);
const sample = program(5, { agent, fingerprint: sha });
const actor = roles => actorForIpc(authInfoFromInvocation(grant({
    tool: get, sub: 'user:42', actor: { kind: 'user', id: 'user:42', roles },
    usr: { id: '42', username: 'operator', roles },
})));
const admin = actor(['admin']);

async function fixture(t, options = {}) {
    const clock = createClock(first);
    const stream = createStream({ at: first });
    const directory = await tempDir(t);
    const open = () => startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: directory }, now: clock.now, startStream: false, timers: false, ...options,
    });
    let core = await open();
    t.after(() => core.stop());
    const call = (op, args = { agent }, who = admin) => core.dispatch({ op, args, actor: who });
    const feed = (...records) => core.processor.processBatch(asItems(records));
    const read = async () => (await call(get)).profile;
    const change = (action, expectedRevision, extra = {}) => call(update, { agent, action, expectedRevision, ...extra });
    const advance = ms => { clock.advance(ms); stream.advance(ms); };
    const policy = { revision: 1, off: [], scanPrivateHome: [] };
    core.store.recordPolicySent({ ...policy, at: first });
    core.processor.processBatch(asItems([stream.firstHello({ policy })], { firstUnnumbered: true }));
    advance(1000);
    feed(stream.snapshot([sample]));
    core.processor.agents.update(agent, { learningUntil: 0 });
    let cpu = 0;
    function tick(load = 2, count = 1) {
        for (let i = 0; i < count; i++) {
            advance(10_000);
            if (stream.at % minute === 1000) feed(stream.snapshot([sample]));
            cpu += load / 10;
            feed(stream.usage([[5, 50, 1, cpu, 1048576]]));
        }
    }
    const start = async () => {
        await change('start', 0);
        feed(stream.snapshot([sample]));
        tick(2, 48);
    };
    return {
        get core() { return core; }, clock, stream, feed, read, call, change, advance, tick, start,
        async restart() { await core.stop(); core = await open(); },
    };
}

test('hourly blocks preserve binary measurements and missing values across out-of-order writes and replay', async t => {
    const { core } = await fixture(t);
    const history = createHistory(core.store);
    const save = (index, cpu) => history.write(agent, {
        at: first + index * minute, values: { arrivals: 0, cpu, rss: null, processes: 1000 },
        opportunities: 65535, resolved: index, unverified: 0, limited: false,
    });
    for (const index of [59, 0, 60, 31, 1]) assert.equal(save(index, index + 0.125), true);
    for (const index of [0, 31, 59, 60]) assert.equal(save(index, 999), false);
    assert.deepEqual(history.rows(agent, first, first + 61 * minute), [0, 1, 31, 59, 60].map(index => ({
        at: first + index * minute, values: { arrivals: 0, cpu: index + 0.125, processes: 1000 },
        opportunities: 65535, resolved: index,
    })));
    const blocks = core.store.db.prepare('SELECT length(samples) AS bytes, typeof(samples) AS type FROM behavior_hours').all();
    assert.equal(blocks.length, 2);
    assert.ok(blocks.every(row => row.type === 'blob' && row.bytes === 60 * 32));
});

test('the profile boundary refuses unknown, unauthorized, malformed and stale requests without side effects', async t => {
    const f = await fixture(t);
    assert.equal((await f.read()).mode, 'off');
    await assert.rejects(f.call(get, { agent: 'Other/absent' }), { code: 'not_found' });
    for (const who of [null, actor(['user']), actor(['admin', 'guest']), { kind: 'internal', name: 'scanner' }]) {
        await assert.rejects(f.call(get, { agent }, who), { code: 'access_denied' });
        await assert.rejects(f.call(update, { agent, action: 'start', expectedRevision: 0 }, who), { code: 'access_denied' });
    }
    await assert.rejects(f.change('start', 0, { autoOpinion: true }), { code: 'bad_request' });
    const db = f.core.store.db;
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM behavior_agents').get().n, 0);
    const results = await Promise.allSettled([f.change('start', 0), f.change('start', 0)]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
    assert.equal(results[1].reason.code, 'stale_revision');
    assert.equal(f.core.store.listAudit({ action: 'behavior.start' }).length, 1);
    const p = await f.read();
    assert.equal(p.revision, 1);
    assert.deepEqual(p.release, { alerts: false, ai: false });
    await assert.rejects(f.change('activate', 1, { digest: sha, features: ['cpu'] }), { code: 'pilot_required' });
    await assert.rejects(f.change('rollback', 1, { digest: sha }), { code: 'pilot_required' });
    assert.equal(f.core.store.listAudit().length, 1);
});

test('eligibility requires distinct UTC dates, full samples and strictly greater levels even for a flat reference', () => {
    assert.equal(summarize([2, 2, null, 2], 'cpu').upper, 27);
    const rows = Array.from({ length: 2880 }, (_, i) => ({ at: first + i * minute, values: { cpu: 2, rss: null } }));
    assert.equal(measure(rows).cpu.ready, false);
    rows.at(-1).at += minute;
    assert.equal(measure(rows).cpu.ready, true);
    assert.equal(measure(rows).rss.ready, false);
    assert.equal(measure(rows.slice(1)).cpu.ready, false);
});

test('real core observes complete minutes only and rolls back with cursor failure', async t => {
    const f = await fixture(t);
    await f.start();
    const before = await f.read();
    assert.equal(before.candidate.state, 'collecting');
    assert.equal(before.current.values.rss, 1);
    assert.equal(before.current.values.arrivals, 0);
    assert.ok(Math.abs(before.current.values.cpu - 2) < 1e-6);
    assert.equal(before.candidate.metrics.cpu.count, 1);
    f.tick(2, 2);
    f.advance(10000);
    const record = f.stream.usage([[5, 50, 1, 10.2, 1048576]]);
    const { store } = f.core;
    const cursor = store.getCursor();
    const setter = store.setCursor;
    store.setCursor = () => { throw new Error('injected failure'); };
    assert.throws(() => f.feed(record), /injected failure/);
    store.setCursor = setter;
    assert.deepEqual(store.getCursor(), cursor);
    assert.equal((await f.read()).candidate.metrics.cpu.count, 1);
    f.feed(record, record);
    assert.equal((await f.read()).candidate.metrics.cpu.count, 2);
    assert.equal(store.listFindings({ rule: 'behavior-anomaly' }).length, 0);
    assert.equal(store.aiCallsOn('2026-10-10'), 0);
    assert.equal(f.core.processor.status().errors, 0);
});

test('monitoring off invalidates the candidate and a failed audit cannot commit an action', async t => {
    const f = await fixture(t);
    await f.start();
    const { store } = f.core;
    const audit = store.addAudit;
    store.addAudit = () => { throw new Error('failed audit'); };
    await assert.rejects(f.change('discard', 1), /failed audit/);
    store.addAudit = audit;
    assert.equal((await f.read()).candidate.state, 'collecting');
    await f.call('security_monitor_agent_monitoring_set', { agent, enabled: false });
    f.tick(20, 12);
    const result = await f.read();
    assert.equal(result.mode, 'off');
    assert.equal(result.candidate, null);
    assert.equal(result.current, null);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM behavior_hours').get().n, 0);
    await assert.rejects(f.change('start', result.revision), { code: 'unavailable' });
    assert.equal(store.listAudit({ action: 'behavior.discard' }).length, 0);
});

// Seed only the historical minutes here. The runtime tracker, seal, controls, episode and restart use the real core.
async function trained(t, release = false) {
    const f = await fixture(t, { behaviorRelease: { alerts: release, ai: false } });
    await f.start();
    const history = createHistory(f.core.store);
    const p = (await f.read()).candidate;
    f.core.store.transaction(() => {
        for (let i = 1; i < 4320; i++) {
            history.write(agent, { at: p.startedAt + i * minute, values: { arrivals: 0, cpu: 2, processes: 1, rss: 1 },
                opportunities: 0, resolved: 0, unverified: 0, limited: false });
        }
    });
    f.advance(p.until + 61_000 - f.clock.now());
    f.core.processor.maintain();
    return f;
}

test('an approved shadow comparison can finish without ever publishing alerts or spending budget', async t => {
    const f = await trained(t);
    const sealed = await f.read();
    assert.equal(sealed.candidate.state, 'sealed');
    assert.equal(sealed.candidate.metrics.cpu.count, 4320);
    assert.deepEqual(sealed.candidate.readyFeatures, ['arrivals', 'processes', 'cpu', 'rss']);
    await assert.rejects(f.change('activate', sealed.revision, { digest: sealed.candidate.digest, features: ['cpu'] }), { code: 'pilot_required' });
    f.tick(40, 84);
    const latest = await f.read();
    assert.equal(latest.candidate.digest, sealed.candidate.digest);
    assert.equal(latest.episodes.active?.shadow, true);
    assert.equal(f.core.store.listFindings({ rule: 'behavior-anomaly' }).length, 0);
    assert.equal(f.core.processor.status().errors, 0);
});

test('only a released, compatible profile can alert and late malicious matches invalidate it durably', async t => {
    const f = await trained(t, true);
    f.tick(2, 48);
    const sealed = await f.read();
    const args = { digest: sealed.candidate.digest, features: ['cpu'] };
    await assert.rejects(f.change('activate', sealed.revision, { ...args, digest: 'c'.repeat(64) }), { code: 'stale_profile' });
    const { profile } = await f.change('activate', sealed.revision, args);
    assert.equal(profile.mode, 'alert');
    f.tick(40, 84);
    const active = await f.read();
    const [finding] = f.core.store.listFindings({ rule: 'behavior-anomaly' });
    assert.equal(active.episodes.active.findingId, finding.id);
    assert.equal(finding.severity, 'medium');
    assert.equal(finding.ai, null);
    await assert.rejects(f.call(get, { agent, episodeId: '0'.repeat(64) }), { code: 'not_found' });
    const { store } = f.core;
    store.db.prepare("INSERT INTO scan_results VALUES(?, 'test', ?, 100, '[{}]')").run(sha, f.clock.now());
    assert.equal((await f.read()).active.state, 'tainted');
    store.db.exec('DELETE FROM scan_results');
    await f.restart();
    f.core.processor.maintain();
    const after = await f.read();
    assert.equal(after.mode, 'paused');
    assert.equal(after.active.digest, args.digest);
    assert.equal(after.active.tainted, true);
    assert.equal(f.core.store.getFinding(finding.id).facts.state, 'interrupted');
});

test('a change of image pauses the old profile but permits a fresh candidate and compatible rollback', async t => {
    const f = await trained(t, true);
    f.tick(2, 48);
    const sealed = await f.read();
    const digest = sealed.candidate.digest;
    const { profile: active } = await f.change('activate', sealed.revision, { digest, features: ['cpu'] });
    const upgrade = { ...sample, owner: { ...sample.owner, instance: 'second', imageRef: 'image/B', imageId: 'sha256:b' } };
    f.advance(minute);
    f.feed(f.stream.snapshot([upgrade]));
    const paused = await f.read();
    assert.equal(paused.mode, 'paused');
    assert.equal(paused.reason, 'incompatible-image');
    await assert.rejects(f.change('start', active.revision), { code: 'stale_revision' });
    await f.change('start', paused.revision);
    f.feed(f.stream.snapshot([upgrade]));
    f.advance(6 * minute);
    f.feed(f.stream.snapshot([upgrade]));
    const replacement = await f.read();
    assert.equal(replacement.mode, 'shadow');
    assert.equal(replacement.active, null);
    assert.equal(replacement.candidate.state, 'collecting');
    assert.equal(replacement.candidate.imageId, 'sha256:b');
    assert.equal(replacement.rollback.digest, digest);
    await assert.rejects(f.change('rollback', replacement.revision, { digest }), { code: 'incompatible' });
    await f.change('discard', replacement.revision);
    f.feed(f.stream.snapshot([sample]));
    const stopped = await f.read();
    await f.change('start', stopped.revision);
    f.tick(2, 48);
    const back = await f.read();
    const { profile } = await f.change('rollback', back.revision, { digest });
    assert.equal(profile.active.digest, digest);
    assert.equal(profile.mode, 'alert');
    assert.equal(profile.candidate, null);
    assert.equal(f.core.store.listAudit({ action: 'behavior.rollback' }).length, 1);
});

test('short retention expires dormant profiles and contributors without erasing administrative evidence', async t => {
    const f = await trained(t, true);
    f.tick(2, 48);
    const sealed = await f.read();
    await f.change('activate', sealed.revision, { digest: sealed.candidate.digest, features: ['rss'] });
    await f.call('security_monitor_agent_monitoring_set', { agent, enabled: false });
    await f.call('security_monitor_settings_update', { retention: { recordsDays: 1 } });
    const db = f.core.store.db;
    assert.ok(db.prepare('SELECT COUNT(*) n FROM behavior_contributors').get().n > 0);
    f.advance(24 * 60 * minute);
    f.core.processor.maintain();
    assert.equal((await f.read()).active, null);
    for (const table of ['behavior_contributors', 'behavior_revisions', 'behavior_pairs', 'behavior_hours']) {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0);
    }
    assert.equal(f.core.store.listAudit({ action: 'behavior.activate' }).length, 1);
});

test('failed pressure pruning rolls back before subscriptions are discarded and can retry', async t => {
    const f = await fixture(t);
    await f.start();
    const { store, processor } = f.core;
    // Exercise genuine behavior-owned page pressure. Shared pressure has a
    // different (non-destructive) recovery path.
    const extraHour = Math.floor(first / 3600000) + 2;
    const fill = () => store.db.prepare('INSERT INTO behavior_hours VALUES(?,?,zeroblob(?))')
        .run(agent, extraHour, 32 * 1024 * 1024);
    fill();
    store.db.exec(`CREATE TRIGGER reject_pause BEFORE UPDATE ON behavior_agents WHEN NEW.mode='paused'
        BEGIN SELECT RAISE(ABORT, 'pause failed'); END`);
    f.advance(minute);
    assert.throws(() => processor.maintain(), /pause failed/);
    const original = await f.read();
    assert.equal(original.mode, 'shadow');
    assert.equal(original.candidate.metrics.cpu.count, 1);
    store.db.exec('DROP TRIGGER reject_pause');
    assert.ok(store.db.prepare('SELECT 1 FROM behavior_hours WHERE hour=?').get(extraHour));
    store.db.prepare('DELETE FROM behavior_hours WHERE hour=?').run(extraHour);
    processor.maintain();
    f.tick(2, 54);
    const resumed = await f.read();
    assert.ok(resumed.candidate.metrics.cpu.count > 1, JSON.stringify(resumed.coverage));
    fill();
    f.advance(minute);
    processor.maintain();
    const stopped = await f.read();
    assert.equal(stopped.mode, 'paused');
    assert.equal(stopped.reason, 'storage-limit');
    assert.equal(stopped.candidate, null);
    const actual = store.db.prepare(`SELECT sum(pgsize) n FROM dbstat
        WHERE name GLOB 'behavior_*' OR name GLOB 'sqlite_autoindex_behavior_*'`).get().n;
    assert.equal(stopped.coverage.bytes, actual);
    assert.ok(actual < 1024 * 1024);
    assert.equal(stopped.readyToStart, true);
    assert.equal((await f.change('start', stopped.revision)).profile.mode, 'shadow');
});

test('normal learning, another policy, and a delayed known-bad update cannot enable scoring', async t => {
    const f = await fixture(t);
    await f.start();
    await f.call('security_monitor_agent_learn_again', { agent });
    f.tick(10, 48);
    const profile = await f.read();
    assert.equal(profile.candidate.metrics.cpu.count, 1);
    f.feed(f.stream.hello({ policy: { revision: 999, off: [], scanPrivateHome: [] } }));
    assert.equal((await f.read()).coverage.state, 'waiting');
    await f.call('security_monitor_settings_update', { knownBad: [sha] });
    await f.call('security_monitor_settings_update', { knownBad: [] });
    assert.equal((await f.read()).candidate.tainted, true);
    assert.equal(f.core.store.listFindings({ rule: 'behavior-anomaly' }).length, 0);
});

test('a later metadata change in a failed usage batch restores the original CPU context', async t => {
    const f = await fixture(t);
    const { store } = f.core;
    f.feed(f.stream.usage([[5, 50, 1, 7, 100]]));
    const setter = store.setCursor;
    store.setCursor = () => { throw Error('abort batch'); };
    assert.throws(() => f.feed(f.stream.usage([[5, 50, 1, 33, 100]]),
        f.stream.usage([[5, 50, 1, 44, 100]]), f.stream.fingerprint(sample, 'exe', 'b'.repeat(64)),
        f.stream.snapshot([{ ...sample, name: 'changed', exe: { ...sample.exe, fingerprint: { sha256: 'c'.repeat(64) } } }]),
        f.stream.changed(sample, 'arguments', { count: 1 })), /abort batch/);
    store.setCursor = setter;
    f.feed(f.stream.changed(sample, 'arguments', { count: 11 }));
    const [finding] = store.listFindings({ rule: 'arguments-rewritten' });
    assert.equal(finding.context.cpuSeconds, 7);
    assert.equal(finding.program.exe.fingerprint.sha256, sha);
    assert.equal(finding.facts.count, 11);
});

test('one burst of 296 mount refusals across 19 agents adds no behavior finding or model call', async t => {
    const { catalog, target } = await import('./robotFixtures.mjs');
    let calls = 0;
    const f = await fixture(t, { behaviorRelease: { alerts: true, ai: true }, aiAdapters: { ...catalog, callModel: async () => {
        calls++;
        return JSON.stringify({ risk: 'medium', explanation: 'Investigate.' });
    } } });
    const records = Array.from({ length: 296 }, (_, i) => program(i + 100, {
        agent: 'Fleet/agent' + i % 19, name: 'tool' + i, exe: '/usr/bin/tool' + i,
        fingerprint: (i + 1).toString(16).padStart(64, '0'),
    }));
    f.feed(f.stream.snapshot(records));
    const groups = Map.groupBy(records, p => p.owner.agent);
    const history = createHistory(f.core.store);
    for (const [ref, list] of groups) {
        f.core.processor.agents.update(ref, { learningUntil: 0 });
        await f.call(update, { agent: ref, action: 'start', expectedRevision: 0 });
        // Supply a previous approved profile so the test cannot pass just because alerting is off.
        const row = history.load(ref);
        const limits = { cpu: 30, rss: 100, arrivals: 5, processes: list.length + 3 };
        const metrics = Object.fromEntries(Object.entries(limits).map(([key, upper]) => [key, { ready: true, upper }]));
        row.active = 'approved-' + ref;
        row.mode = 'alert';
        row.features = [...Object.keys(metrics), 'relationships'];
        row.autoOpinion = true;
        history.saveProfile({ ...list[0].owner, schema: 1, id: row.active, state: 'sealed', digest: sha, sealedAt: first,
            expiresAt: first + 86400000, metrics, relationships: { ready: true } });
        history.save(row);
        f.core.processor.behavior.afterChange(ref);
    }
    await f.call('security_monitor_settings_update', { ai: target });
    let cpu = 0, extra = 0;
    function observe(ticks, busy = false) {
        for (let i = 0; i < ticks; i++) {
            f.advance(10_000);
            cpu += 0.01;
            if (busy) extra += 5;
            if (i % 6 === 0) f.feed(f.stream.snapshot(records));
            for (const list of groups.values()) {
                f.feed(f.stream.usage(list.map(p => [p.pid, p.start, 1, cpu + (p.pid === 100 ? extra : 0), 1048576])));
            }
        }
    }
    observe(60);
    for (const [ref, list] of groups) {
        const { profile } = await f.call(get, { agent: ref });
        assert.equal(profile.mode, 'alert');
        assert.equal(profile.current.values.processes, list.length);
    }
    for (let part = 0; part < 3; part++) {
        const burst = records.filter((_, i) => i % 3 === part).map(p => ({
            ...f.stream.unavailable(p, 'exe'), reason: 'mount origin could not be verified',
        }));
        f.feed(...burst);
        f.feed(...burst);
        observe(1);
    }
    observe(36);
    await f.core.aiIdle();
    assert.equal(f.core.store.listFindings({ rule: 'scan-refused', limit: 500 }).length, 296);
    assert.equal(f.core.store.listFindings({ rule: 'behavior-anomaly' }).length, 0);
    assert.equal(calls, 0);
    assert.equal(f.core.processor.status().errors, 0);
    observe(36, true);
    await f.core.aiIdle();
    const alerts = f.core.store.listFindings({ rule: 'behavior-anomaly' });
    assert.deepEqual(alerts.map(a => [a.agent, a.severity]), [['Fleet/agent0', 'medium']]);
    assert.equal(calls, 0);
    assert.equal(f.core.processor.status().errors, 0);
    f.feed(f.stream.started(program(9999, { agent: 'Fleet/agent0', name: 'independent', exe: '/usr/bin/independent', fingerprint: 'd'.repeat(64) })));
    await f.core.aiIdle();
    assert.equal(calls, 1);
    assert.equal(f.core.store.listFindings({ rule: 'new-program' })[0].ai.status, 'ok');
});

test('ten thousand qualifying minute observations stay in one episode and never change other findings', async t => {
    const f = await fixture(t);
    const { store, processor } = f.core;
    const unrelated = store.upsertFinding({ agent, rule: 'R3', title: 'Unrelated', severity: 'high', key: 'independent', at: first });
    const before = store.getFinding(unrelated.id);
    store.transaction(() => {
        for (let i = 0; i < 10_000; i++) {
            processor.behavior.episodes.observe({ agent, owner: sample.owner, profileKey: sha, revision: 1,
                at: first + i * minute, metrics: { cpu: { upper: 27 } }, values: { cpu: 38 }, alert: true });
        }
    });
    const [result] = store.listFindings({ rule: 'behavior-anomaly' });
    assert.equal(result.facts.validMinutes, 10_000);
    assert.equal(processor.behavior.episodes.summary(agent).recent.length, 1);
    assert.deepEqual(store.getFinding(unrelated.id), before);
});

test('late loss invalidates training and drift only includes observations after sealing', async t => {
    const f = await fixture(t);
    await f.start();
    const before = await f.read();
    const at = before.current.at;
    f.feed(f.stream.gap({ from: at + 1000, to: at + 3000, scope: agent, reason: 'overrun' }));
    const after = await f.read();
    assert.equal(after.candidate.state, 'insufficient');
    assert.equal(after.candidate.limited, true);
    assert.ok(after.current.reasons.includes('late-contradiction'));
    const trainedFixture = await trained(t);
    const sealed = await trainedFixture.read();
    assert.equal(sealed.drift.metrics.cpu.count, 0);
    assert.equal(sealed.drift.metrics.cpu.ready, false);
});

test('one burst cannot overfill the relationship cap on a nearly full candidate', async t => {
    const f = await fixture(t);
    await f.start();
    const h = createHistory(f.core.store);
    const c = h.profile(h.load(agent).candidate);
    const bucket = { hashes: [], edges: [], limited: false, opportunities: 0, resolved: 0, unverified: 0 };
    const edges = Array.from({ length: 270 }, (_, i) => ({ parent: String(i % 20).padStart(64, '0'), child: String(Math.floor(i / 20) + 32).padStart(64, '0') }));
    h.collect(c, { ...bucket, edges: edges.slice(0, 250) });
    h.collect(c, { ...bucket, edges: edges.slice(250) });
    assert.equal(h.pairs(c.id).length, 256);
    assert.equal(c.limited, true);
    assert.equal(h.fit(c, f.clock.now()).state, 'insufficient');
});

test('late gap straddling a sealed cutoff prevents activation and retains the measured digest', async t => {
    const f = await trained(t, true);
    f.tick(2, 60);
    const before = await f.read();
    assert.ok(before.current.at > before.candidate.until);
    f.feed(f.stream.gap({ from: before.candidate.until - 1, to: before.candidate.until + minute, scope: agent, reason: 'overrun' }));
    const after = await f.read();
    assert.equal(after.candidate.digest, before.candidate.digest);
    assert.deepEqual(after.candidate.readyFeatures, []);
    assert.equal(after.candidate.limited, true);
    assert.equal(after.candidate.state, 'insufficient');
    await assert.rejects(f.change('activate', after.revision, { digest: before.candidate.digest, features: ['cpu'] }), { code: 'stale_profile' });
});

test('admission requires an unambiguous live primary identity and reports missing proof', async t => {
    const f = await fixture(t);
    const ref = 'Test/missing';
    const incomplete = program(123, { agent: ref, ownerExtra: { instance: '', enableGeneration: '' }, fingerprint: sha });
    f.feed(f.stream.snapshot([incomplete]));
    const { profile } = await f.call(get, { agent: ref });
    assert.equal(profile.readyToStart, false);
    assert.equal(profile.coverage.reason, 'incomplete-identity');
    await assert.rejects(f.call(update, { agent: ref, action: 'start', expectedRevision: 0 }), { code: 'unavailable' });
    const good = program(123, { agent: ref, fingerprint: sha });
    const other = program(124, { agent: ref, ownerExtra: { instance: 'different' }, fingerprint: sha });
    f.feed(f.stream.snapshot([good, other]));
    assert.equal((await f.call(get, { agent: ref })).profile.readyToStart, false);
    f.feed(f.stream.snapshot([good]));
    assert.equal((await f.call(get, { agent: ref })).profile.readyToStart, true);
});

test('both policy echo orders preserve unrelated agents and require acknowledgement for the switched agent', async t => {
    for (const echoFirst of [true, false]) {
        const f = await fixture(t, { fetchImpl: async () => { throw Error('offline'); } });
        await f.start();
        const before = await f.read();
        const other = 'Test/other';
        await f.call('security_monitor_agent_monitoring_set', { agent: other, enabled: false });
        const offRevision = f.core.store.policyFloor();
        const echo = () => f.feed(f.stream.hello({ policy: { revision: offRevision, off: [other], scanPrivateHome: [] } }));
        if (echoFirst) echo();
        f.tick(2, 1);
        if (!echoFirst) echo();
        const after = await f.read();
        assert.equal(after.coverage.state, 'observing');
        assert.equal(after.coverage.readyAt, before.coverage.readyAt);
        assert.equal(after.revision, before.revision);
        await f.call('security_monitor_agent_monitoring_set', { agent: other, enabled: true });
        f.feed(f.stream.snapshot([sample, program(6, { agent: other, fingerprint: sha })]));
        const readOther = async () => (await f.call(get, { agent: other })).profile;
        assert.equal((await readOther()).readyToStart, false);
        await assert.rejects(f.call(update, { agent: other, action: 'start', expectedRevision: 0 }), { code: 'unavailable' });
        echo(); // The stream has not confirmed the newer on switch yet.
        assert.equal((await readOther()).readyToStart, false);
        const latest = f.core.store.policyFloor();
        f.feed(f.stream.hello({ policy: { revision: latest, off: [], scanPrivateHome: [] } }));
        assert.equal((await readOther()).readyToStart, true);
        f.feed(f.stream.hello({ policy: { revision: 9999, off: [], scanPrivateHome: [] } }));
        assert.equal((await f.read()).coverage.state, 'waiting');
    }
});

test('reactivating the exact reviewed digest preserves the parallel candidate and rejects stale input', async t => {
    const f = await trained(t, true);
    f.tick(2, 48);
    const initial = await f.read();
    const digest = initial.candidate.digest;
    const args = { digest, features: ['cpu'] };
    await f.change('activate', initial.revision, args);
    const activated = await f.read();
    await f.call('security_monitor_agent_mode_set', { agent, r6Enabled: false });
    assert.equal((await f.read()).mode, 'alert');
    await f.change('shadow', activated.revision);
    await f.change('start', (await f.read()).revision);
    f.tick(2, 48);
    const before = await f.read();
    await assert.rejects(f.change('activate', before.revision, { ...args, digest: sha }), { code: 'stale_profile' });
    const { profile } = await f.change('activate', before.revision, args);
    assert.equal(profile.mode, 'alert');
    assert.equal(profile.active.digest, digest);
    assert.equal(profile.rollback, null);
    assert.equal(profile.candidate.id, before.candidate.id);
    assert.equal(f.core.store.listAudit({ action: 'behavior.activate' }).length, 2);
    await assert.rejects(f.change('activate', before.revision, args), { code: 'stale_revision' });
    await f.call('security_monitor_agent_mode_set', { agent, mode: 'relaxed' });
    assert.equal((await f.read()).mode, 'shadow');
    f.tick(2, 48);
    await assert.rejects(f.change('activate', (await f.read()).revision, args), { code: 'incompatible' });
});

test('a late child hash settles a counted arrival after exit without creating another and survives restart', async t => {
    const f = await fixture(t);
    await f.start();
    const hash = 'b'.repeat(64);
    const child = { ...program(7, { agent, name: 'child', exe: '/usr/bin/child' }), ppid: sample.pid };
    f.feed(f.stream.started(child));
    f.advance(1000);
    f.feed(f.stream.exited(child), f.stream.fingerprint(child, 'exe', hash));
    f.tick(2, 14);
    const before = await f.read();
    assert.equal(before.current.values.arrivals, 1);
    assert.equal(before.candidate.relationships.resolved, 1);
    assert.equal(before.candidate.assurance.contributors, 2);
    assert.equal(before.candidate.assurance.unresolved, 0);
    assert.equal(before.candidate.assurance.unscanned, 2);
    await f.restart();
    f.core.store.db.prepare("INSERT INTO scan_results VALUES(?, 'test', ?, 100, '[]')").run(hash, f.clock.now());
    assert.equal((await f.read()).candidate.assurance.unscanned, 1);
    await f.call('security_monitor_settings_update', { knownBad: [hash] });
    await f.call('security_monitor_settings_update', { knownBad: [] });
    assert.equal((await f.read()).candidate.tainted, true);
});

test('an unresolved departed contributor prevents promotion even after restart', async t => {
    const f = await fixture(t);
    await f.start();
    const child = program(7, { agent, name: 'child', exe: '/usr/bin/child' });
    f.feed(f.stream.started(child), f.stream.exited(child));
    f.tick(2, 14);
    await f.restart();
    const c = (await f.read()).candidate;
    assert.equal(c.limited, false, 'no contributor records were truncated');
    assert.ok(c.assurance.unresolved >= 1);
    assert.equal(c.relationships.ready, false);
});

test('a late gap in the last recovery minute corrects the episode and its published summary', async t => {
    const f = await trained(t, true);
    f.tick(2, 48);
    const p = await f.read();
    await f.change('activate', p.revision, { digest: p.candidate.digest, features: ['cpu'] });
    f.tick(40, 84);
    f.tick(2, 36);
    const e = (await f.read()).episodes.recent[0];
    assert.equal(e.state, 'recovered');
    f.feed(f.stream.gap({ from: e.end - minute, to: e.end, scope: agent }));
    const current = await f.read();
    assert.equal(current.episodes.recent[0].reviewRequired, true);
    assert.equal(f.core.store.getFinding(e.findingId).facts.state, 'interrupted');
    assert.equal(current.coverage.state, 'observing');
});

test('a late fit preserves the fixed input across a restart and an unacknowledged policy', async t => {
    const f = await fixture(t);
    await f.start();
    const history = createHistory(f.core.store);
    const p = (await f.read()).candidate;
    f.core.store.transaction(() => {
        for (let i = 1; i < 4320; i++) {
            history.write(agent, { at: p.startedAt + i * minute, values: { arrivals: 0, cpu: 2, processes: 1, rss: 1 },
                opportunities: 0, resolved: 0, unverified: 0, limited: false });
        }
    });
    f.advance(p.until + 2 * 60 * minute - f.clock.now());
    await f.restart();
    f.core.processor.maintain();
    assert.equal((await f.read()).candidate.metrics.cpu.count, 4320);
    f.feed(f.stream.hello({ policy: { revision: 1, off: [], scanPrivateHome: [] } }));
    f.core.processor.maintain();
    const candidate = (await f.read()).candidate;
    assert.equal(candidate.state, 'sealed');
    assert.equal(candidate.metrics.cpu.count, 4320);
});

test('if configured retention removes training samples, the incomplete candidate cannot be approved', async t => {
    const f = await fixture(t);
    await f.call('security_monitor_settings_update', { retention: { recordsDays: 3 } });
    await f.start();
    const p = (await f.read()).candidate;
    f.advance(p.until + 2 * 60 * minute - f.clock.now());
    f.core.processor.maintain();
    const after = await f.read();
    assert.equal(after.candidate.state, 'insufficient');
    assert.equal(after.candidate.limited, true);
    assert.deepEqual(after.candidate.readyFeatures, []);
    assert.equal(createHistory(f.core.store).rows(agent, p.startedAt, p.until).length, 0);
});

test('shared pressure preserves the candidate and resumes only with fresh coverage', async t => {
    const f = await fixture(t);
    await f.start();
    const { store, processor } = f.core;
    const before = await f.read();
    const size = store.storageUsage;
    for (const pressure of [{ liveBytes: 495.5 * 1024 * 1024 }, { walBytes: 33 * 1024 * 1024 }]) {
        store.storageUsage = () => ({ ...size(), ...pressure });
        f.advance(minute);
        processor.maintain();
        const limited = await f.read();
        assert.equal(limited.candidate?.id, before.candidate.id);
        assert.equal(limited.candidate.metrics.cpu.count, 1);
        assert.equal(limited.coverage.reason, 'storage-limit');
        assert.equal(limited.readyToStart, false);
        assert.equal(limited.mode, 'shadow');
        assert.ok(processor.behavior.health().warning);
    }
    store.storageUsage = size;
    f.advance(minute);
    processor.maintain();
    assert.equal((await f.read()).coverage.state, 'waiting');
    f.tick(2, 60);
    assert.equal((await f.read()).coverage.state, 'observing');
    assert.ok((await f.read()).candidate.metrics.cpu.count > 1);
});

test('shared-pressure suspension does not hide a late gap affecting retained training input', async t => {
    const f = await fixture(t);
    await f.start();
    const { store, processor } = f.core;
    const at = (await f.read()).current.at;
    const size = store.storageUsage;
    store.storageUsage = () => ({ ...size(), liveBytes: 495.5 * 1024 * 1024 });
    f.advance(minute);
    processor.maintain();
    assert.equal((await f.read()).coverage.reason, 'storage-limit');
    f.feed(f.stream.gap({ from: at + 1000, to: at + 3000, scope: agent, reason: 'overrun' }));
    store.storageUsage = size;
    assert.equal((await f.read()).candidate.state, 'insufficient');
});

test('unavailable proof permits numerical shadow comparison but never relationship or alert promotion', async t => {
    const f = await fixture(t, { behaviorRelease: { alerts: true } });
    await f.start();
    const child = program(9, { agent, name: 'large', exe: '/usr/bin/large' });
    f.feed(f.stream.started(child), f.stream.unavailable(child, 'exe', 'too-large'), f.stream.exited(child));
    f.tick(2, 14);
    const history = createHistory(f.core.store);
    const p = (await f.read()).candidate;
    assert.ok(p.assurance.unresolved > 0);
    f.core.store.transaction(() => {
        for (let at = p.startedAt; at < p.until; at += minute) {
            history.write(agent, { at, values: { arrivals: 0, cpu: 2, processes: 1, rss: 1 },
                opportunities: 0, resolved: 0, unverified: 0, limited: false });
        }
    });
    f.advance(p.until + 61000 - f.clock.now());
    f.core.processor.maintain();
    await f.restart();
    const policy = { revision: 1, off: [], scanPrivateHome: [] };
    f.core.processor.processBatch(asItems([f.stream.firstHello({ policy })], { firstUnnumbered: true }));
    f.tick(40, 90);
    const after = await f.read();
    assert.equal(after.candidate.state, 'sealed');
    assert.ok(after.candidate.assurance.unresolved > 0);
    assert.deepEqual(after.candidate.readyFeatures, ['arrivals', 'processes', 'cpu', 'rss']);
    assert.equal(after.episodes.active?.shadow, true);
    assert.equal(f.core.store.listFindings({ rule: 'behavior-anomaly' }).length, 0);
    await assert.rejects(f.change('activate', after.revision, { digest: after.candidate.digest, features: ['cpu'] }), { code: 'incompatible' });
});

test('three-day retention fits a window starting at :59 before trimming its first block', async t => {
    const f = await fixture(t);
    await f.call('security_monitor_settings_update', { retention: { recordsDays: 3 } });
    f.advance(53 * minute);
    await f.start();
    const history = createHistory(f.core.store);
    const p = (await f.read()).candidate;
    assert.equal(new Date(p.startedAt).getUTCMinutes(), 59);
    f.core.store.transaction(() => {
        for (let at = p.startedAt; at < p.until; at += minute) {
            history.write(agent, { at, values: { arrivals: 0, cpu: 2, processes: 1, rss: 1 },
                opportunities: 0, resolved: 0, unverified: 0, limited: false });
        }
    });
    f.advance(p.until + minute - f.clock.now());
    f.core.processor.maintain(f.clock.now(), { fitProfiles: false });
    f.advance(30000);
    f.core.processor.maintain();
    const after = await f.read();
    assert.equal(after.candidate.state, 'sealed');
    assert.equal(after.candidate.metrics.cpu.count, 4320);
    assert.equal(history.rows(agent, p.startedAt, p.startedAt + minute).length, 0);
});
