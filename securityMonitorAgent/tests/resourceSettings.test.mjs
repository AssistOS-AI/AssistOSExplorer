import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { actorForIpc } from '../lib/admin.mjs';
import { METRIC_KEYS, METRICS } from '../lib/resourceAlerts.mjs';
import { normalizeSettings } from '../lib/settings.mjs';
import { samePolicyLists } from '../lib/streamClient.mjs';
import { startCore } from '../server/core.mjs';
import { createSigner, startFakeRouter } from './fakeRouter.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({
    tool: 'security_monitor_settings_update', sub: 'user:42', actor: { kind: 'user', id: 'user:42', roles: ['admin'] },
    usr: { id: '42', username: 'admin-user', roles: ['admin'] },
})));

async function setup(t) {
    const directory = await tempDir(t);
    const router = await startFakeRouter(t, { onPost(entry, state) {
        const { diskMetrics } = JSON.parse(entry.body);
        if (diskMetrics) state.policy.diskMetrics = diskMetrics;
    } });
    const clock = createClock();
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, ...router.env };
    const start = () => startCore({ env, now: clock.now, startStream: false, timers: false, signImpl: createSigner().sign });
    let core = await start();
    t.after(() => core.stop());
    const call = (op, args = {}) => core.dispatch({ op: 'security_monitor_' + op, args, actor: admin });
    return { router, clock, call, get core() { return core; }, async restart() { await core.stop(); core = await start(); } };
}

test('resource limits accept partial administrator edits without losing other limits or changing R6', async t => {
    const world = await setup(t);
    const { call, router } = world;
    const before = (await call('settings_get')).settings;
    assert.deepEqual(Object.keys(before.resourceAlerts), METRIC_KEYS);
    assert.ok(Object.values(before.resourceAlerts).every(rule => !rule.enabled));
    const patch = { resourceAlerts: { cpu: { threshold: 150.25, enabled: true }, runtime: { threshold: 25, severity: 'high' } } };
    const answer = await call('settings_update', patch);
    assert.deepEqual(answer.changed, ['resourceAlerts']);
    assert.deepEqual(answer.resourceCoverage.waiting, ['cpu']);
    assert.deepEqual((await call('settings_update', patch)).changed, []);
    const result = await call('settings_update', { resourceAlerts: { cpu: { sustainSeconds: 30 } } });
    assert.deepEqual(result.settings.resourceAlerts.cpu, { enabled: true, threshold: 150.25, sustainSeconds: 30, severity: 'high' });
    assert.deepEqual(result.settings.resourceAlerts.runtime, { ...before.resourceAlerts.runtime, threshold: 25, severity: 'high' });
    assert.equal(router.requests.length, 0);
    await world.restart();
    assert.deepEqual((await call('settings_get')).settings, result.settings);
    const audit = (await call('audit_list', { action: 'settings.update' })).entries;
    assert.equal(audit.length, 2);
    assert.equal(audit[0].actor.name, 'admin-user');
    assert.deepEqual(audit[0].detail.changed, ['resourceAlerts']);
    const { agent } = await call('agent_mode_set', { agent: 'repo/test', exceptions: METRIC_KEYS.map(key => METRICS[key].rule) });
    assert.equal(agent.r6Enabled, true);
});

test('out-of-range settings and unknown fields reject the entire edit before audit and policy', async t => {
    const { call, router } = await setup(t);
    const before = await call('settings_get');
    for (const resourceAlerts of [
        null, [], { notAMetric: {} }, { memory: 2 }, { cpu: { enabled: 1 } }, { cpu: { threshold: 0 } },
        { diskWritten: { sustainSeconds: 1 } }, { diskFootprint: { severity: 'critical' } }, { diskIo: { sustainSeconds: -1 } },
        { memory: { threshold: Infinity } }, { memory: { threshold: 0.001 } }, { runtime: { threshold: 1.1 } },
        { cpu: { threshold: 1000001 } }, { cpu: { sustainSeconds: 86401 } }, { diskIo: { threshold: '5' } },
    ]) {
        await assert.rejects(call('settings_update', { learningWindowHours: 9, resourceAlerts }), { code: 'invalid_settings' });
    }
    assert.deepEqual(await call('settings_get'), before);
    assert.equal((await call('audit_list')).entries.length, 0);
    assert.equal(router.requests.length, 0);
    assert.doesNotThrow(() => normalizeSettings({ resourceAlerts: { diskIo: { threshold: 0.01, sustainSeconds: 86400 } } }));
});

test('only a change in requested disk measurements posts a new policy, and a legacy rejection preserves the switch list', async t => {
    const { router, core, call } = await setup(t);
    await call('agent_monitoring_set', { agent: 'repo/off', enabled: false });
    router.nextPostStatus = { status: 400, body: { ok: false, code: 'invalid_policy' } };
    const saved = await call('settings_update', { resourceAlerts: { diskWritten: { enabled: true } }, privateHomeScan: { 'repo/scan': true } });
    assert.equal(saved.policy.error, 'disk_metrics_unavailable');
    assert.deepEqual(saved.resourceCoverage.unavailable, ['diskWritten']);
    assert.deepEqual(router.policy.off, ['repo/off']);
    assert.deepEqual(router.policy.scanPrivateHome, ['repo/scan']);
    assert.equal(router.policy.diskMetrics, undefined);
    assert.deepEqual(core.store.policySent(2).diskMetrics, ['io']);
    assert.ok(samePolicyLists(core.store.policySent(3), router.policy));
    assert.equal(samePolicyLists(core.store.policySent(2), router.policy), false);
    await call('settings_update', { resourceAlerts: { diskWritten: { threshold: 50 } } });
    assert.equal(router.requests.length, 3);
    const updated = await call('settings_update', { resourceAlerts: { diskFootprint: { enabled: true }, diskIo: { enabled: true } } });
    assert.equal(updated.policy.state, 'sent');
    assert.deepEqual(router.policy.diskMetrics, ['io', 'openFiles']);
    assert.ok(samePolicyLists(core.store.policySent(4), router.policy));
    await call('settings_update', { resourceAlerts: { diskIo: { enabled: false } } });
    assert.equal(router.requests.length, 4, 'diskWritten still needs IO accounting');
    await call('settings_update', { resourceAlerts: { diskWritten: { enabled: false } } });
    assert.deepEqual(router.policy.diskMetrics, ['openFiles']);
    await call('settings_update', { resourceAlerts: { diskFootprint: { enabled: false } } });
    assert.equal(router.policy.diskMetrics, undefined);
});

test('a known process still raises a configured alert and status distinguishes missing and partial measurements', async t => {
    const { call, clock, core } = await setup(t);
    await call('settings_update', { resourceAlerts: {
        cpu: { enabled: true, sustainSeconds: 0 }, diskFootprint: { enabled: true }, runtime: { enabled: true },
    } });
    const stream = createStream({ at: clock.now() });
    const prog = program(88, { fingerprint: 'd'.repeat(64) });
    const id = [prog.pid, prog.start, prog.gen];
    const sample = (cpu, extra) => stream.usage([[...id, cpu, 1024, extra]]);
    core.processor.processBatch(asItems([stream.snapshot([prog]), sample(1)]));
    assert.equal(core.processor.known.count(prog.owner.agent), 1);
    assert.deepEqual((await call('settings_get')).resourceCoverage.unavailable, ['diskFootprint', 'runtime']);
    stream.advance(10000);
    core.processor.processBatch(asItems([sample(11)]));
    const [alert] = (await call('findings_list', { rule: 'resource-cpu' })).findings;
    assert.equal(alert.program.pid, prog.pid);
    assert.equal(alert.facts.value, 100);
    assert.equal(alert.facts.unit, '%');
    assert.equal((await call('findings_list', { rule: 'R6' })).count, 0);
    assert.equal((await call('status_get')).status.openFindings.high, 1);
    stream.advance(10000);
    core.processor.processBatch(asItems([sample(12, { v: 1, bootId: '0123456789abcdef', sampledBootMs: 20000, ageSeconds: 10,
        openFiles: { status: 'partial', sampledBootMs: 20000, allocatedBytes: '900' } })]));
    assert.deepEqual((await call('status_get')).status.resourceCoverage.partial, ['diskFootprint']);
});
