import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { actorForIpc } from '../lib/admin.mjs';
import * as rules from '../lib/rules.mjs';
import * as baseline from '../lib/baseline.mjs';
import { startCore } from '../server/core.mjs';
import { until } from './fakeRouter.mjs';
import { grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';
import { catalog, target } from './robotFixtures.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const agent = 'AchillesIDE/gitAgent';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function setup(t, aiAdapters = catalog) {
    const directory = await tempDir(t);
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' };
    const start = () => startCore({ env, rules, baseline, timers: false, startStream: false, aiAdapters });
    const core = await start();
    const call = (op, args = {}) => core.dispatch({ op, args, actor: admin });
    return { core, call, env, start };
}
function feed(core, count) {
    const stream = createStream({ at: Date.now() });
    core.processor.agents.ensure(agent, stream.at);
    core.processor.agents.update(agent, { firstSeen: 1, learningUntil: 0 });
    core.processor.processBatch(asItems(Array.from({ length: count }, (_, i) => stream.started(program(i + 10, { agent, name: `tool${i}`, exe: `/usr/bin/tool${i}`, fingerprint: String(i + 1).padStart(64, '0') })))));
    return core.store.listFindings({ rule: 'new-program' });
}

test('legacy model-only settings stay off after database restart', async t => {
    const { core, start } = await setup(t);
    core.store.writeSettings({ ai: { model: 'soul_gateway/fast', dailyBudget: 10 } });
    await core.stop();
    const restarted = await start();
    t.after(() => restarted.stop());
    const result = await restarted.dispatch({ op: 'security_monitor_settings_get', args: {}, actor: admin });
    assert.equal(result.settings.ai.dailyBudget, 10);
    assert.equal(result.settings.ai.robotId, null);
    assert.equal(result.settings.ai.model, null);
    feed(restarted, 1);
    await restarted.aiIdle();
    assert.equal(restarted.store.listFindings({ rule: 'new-program' })[0].ai, null);
});

test('slow model validation preserves an overlapping unrelated settings patch', async t => {
    const gate = deferred();
    let entered = false;
    const { core, call } = await setup(t, { ...catalog, loadModels: async () => { entered = true; await gate.promise; return [{ id: 'sonnet', label: 'Sonnet' }]; } });
    t.after(() => core.stop());
    const selecting = call('security_monitor_settings_update', { ai: target });
    await until(() => entered);
    await call('security_monitor_settings_update', { learningWindowHours: 2 });
    gate.resolve();
    await selecting;
    const { settings } = await call('security_monitor_settings_get');
    assert.equal(settings.learningWindowHours, 2);
    assert.equal(settings.ai.model, 'sonnet');
});

test('changing target aborts automatic and manual calls and discards late answers', async t => {
    const pending = [];
    const adapters = { ...catalog, callModel: ({ signal }) => { const gate = deferred(); pending.push({ signal, ...gate }); return gate.promise; } };
    const { core, call } = await setup(t, adapters);
    t.after(() => core.stop());
    await call('security_monitor_settings_update', { ai: target });
    const findings = feed(core, 2);
    await until(() => pending.length === 1);
    const manual = call('security_monitor_ai_opinion_request', { id: findings[1].id });
    await until(() => pending.length === 2);
    await call('security_monitor_settings_update', { ai: { model: null } });
    assert.ok(pending.every(item => item.signal.aborted));
    for (const item of pending) item.resolve(JSON.stringify({ risk: 'high', explanation: 'late' }));
    await manual;
    await core.aiIdle();
    for (const finding of findings) {
        const stored = core.store.getFinding(finding.id);
        assert.equal(stored.severity, 'medium');
        assert.equal(stored.ai, null);
    }
    assert.equal(pending.length, 2, 'queued automatic work is discarded');
});

test('concurrent manual and automatic opinions share the daily budget', async t => {
    const gate = deferred();
    let calls = 0;
    const { core, call } = await setup(t, { ...catalog, callModel: async () => { calls++; await gate.promise; return JSON.stringify({ risk: 'low', explanation: 'fine' }); } });
    t.after(() => core.stop());
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 1 } });
    const findings = feed(core, 2);
    await until(() => calls === 1);
    const result = await call('security_monitor_ai_opinion_request', { id: findings[1].id });
    assert.equal(result.ok, false);
    assert.equal(result.finding.ai.reason, 'budget-exhausted');
    assert.equal(calls, 1);
    gate.resolve();
    await core.aiIdle();
    assert.equal(calls, 1);
});

test('opinions refused for a login spend nothing of the daily budget', async t => {
    let loggedIn = false;
    const { core, call } = await setup(t, { ...catalog, callModel: async () => {
        if (!loggedIn) throw Object.assign(new Error('RoboTeam request failed.'), { code: 'login-required' });
        return JSON.stringify({ risk: 'low', explanation: 'fine' });
    } });
    t.after(() => core.stop());
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 1 } });
    const findings = feed(core, 3);
    await core.aiIdle();
    assert.deepEqual(findings.map(finding => core.store.getFinding(finding.id).ai.reason), ['login-required', 'login-required', 'login-required']);
    loggedIn = true;
    assert.equal((await call('security_monitor_ai_opinion_request', { id: findings[0].id })).finding.ai.risk, 'low');
    assert.equal((await call('security_monitor_ai_opinion_request', { id: findings[1].id })).finding.ai.reason, 'budget-exhausted');
});
