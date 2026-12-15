import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { IPC_SECRET_ENV, IPC_SOCKET_ENV, callIpc } from '../lib/ipc.mjs';
import * as rules from '../lib/rules.mjs';
import { findingUpdate } from '../lib/ops/findings.mjs';
import { startCore } from '../server/core.mjs';
import { agentRoot, createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const actorFor = (options) => actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', ...options })));
const admin = actorFor({ sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } });
const nonAdmin = actorFor({ sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: ['user'] } });
const internal = { kind: 'internal', name: 'scanner' };

async function open(t, options = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const core = await startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' },
        now: clock.now, rules, baseline, startStream: false, timers: false, ...options,
    });
    t.after(() => core.stop());
    const call = (op, args = {}, actor = admin) => core.dispatch({ op, args, actor });
    const stream = createStream({ at: clock.now() });
    return { core, call, clock, stream, directory };
}

const feed = (core, records) => core.processor.processBatch(asItems(records));

test('who may call what: administrators the tools, internal callers the internal operations, nobody else anything', async (t) => {
    const { call } = await open(t);
    await assert.doesNotReject(call('security_monitor_status_get'));
    await assert.rejects(call('security_monitor_status_get', {}, nonAdmin), (error) => error.code === 'access_denied');
    await assert.rejects(call('security_monitor_status_get', {}, internal), (error) => error.code === 'access_denied');
    await assert.rejects(call('security_monitor_status_get', {}, null), (error) => error.code === 'access_denied');
    await assert.rejects(call('security_monitor_status_get', {}, { kind: 'user', user: { id: 'x', roles: ['admin'] } }), (error) => error.code === 'access_denied', 'roles without a verified invocation');
    await assert.rejects(call('scanner_next', {}, admin), (error) => error.code === 'access_denied', 'an internal operation is closed to an administrator');
    await assert.rejects(call('notify_findings_new', {}, internal), (error) => error.code === 'unknown_operation', 'the notifier\'s operations are not registered');
    await assert.rejects(call('nope'), (error) => error.code === 'unknown_operation');
    await assert.rejects(call('security_monitor_status_get', [], admin), (error) => error.code === 'bad_request');
});

test('status: stream health, gaps, deployment, storage and the banners the page shows', async (t) => {
    const { core, call, clock, stream } = await open(t);
    const fresh = (await call('security_monitor_status_get')).status;
    assert.equal(fresh.stream.connected, false);
    assert.deepEqual(fresh.banners.map((banner) => banner.code), ['stream-stale']);
    assert.equal(fresh.storage.nearlyFull, false);
    assert.equal(fresh.deployment.supported, true);
    assert.equal(fresh.ai.state, 'off');
    // A stream with records and a gap.
    core.client.start();
    core.client.stop();
    feed(core, [stream.gap({ reason: 'overrun', scope: 'all' })]);
    clock.advance(1000);
    const withGap = (await call('security_monitor_status_get')).status;
    assert.equal(withGap.coverage.degraded, true);
    assert.deepEqual(withGap.coverage.gaps.map((gap) => gap.reason), ['overrun']);
    assert.ok(withGap.banners.some((banner) => banner.code === 'coverage-gap'));
    assert.deepEqual(withGap.stream.cursor, { epoch: stream.epoch, seq: 1 });
    // An unsupported deployment replaces the staleness banner by its own.
    feed(core, [{ t: 'hello', e: null, s: 0, at: clock.now(), supported: false, reason: 'the Router is not running inside a Ploinky Box', holders: [], policy: null }]);
    const unsupported = (await call('security_monitor_status_get')).status;
    assert.equal(unsupported.deployment.supported, false);
    assert.match(unsupported.deployment.reason, /not running inside a Ploinky Box/);
    assert.ok(unsupported.banners.some((banner) => banner.code === 'unsupported-deployment'));
    assert.equal(unsupported.banners.some((banner) => banner.code === 'stream-stale'), false);
});

test('findings: list with filters, get, acknowledge, dismiss, note; every action is audited with the administrator\'s identity', async (t) => {
    const { core, call, clock } = await open(t);
    const raise = (rule, severity, agent = 'AchillesIDE/explorer') => core.store.upsertFinding({ agent, rule, key: rule, severity, title: `T ${rule}`, owner: { kind: 'agent', agent, canary: false }, at: clock.now() }).id;
    const high = raise('R2', 'high');
    const low = raise('R5', 'low');
    raise('R4', 'medium', 'AchillesIDE/roboWorkAgent');
    const all = await call('security_monitor_findings_list', {});
    assert.deepEqual(all.findings.map((finding) => finding.severity), ['high', 'medium', 'low'], 'most severe first');
    assert.deepEqual((await call('security_monitor_findings_list', { agent: 'AchillesIDE/roboWorkAgent' })).findings.map((finding) => finding.rule), ['R4']);
    assert.equal((await call('security_monitor_findings_list', { status: 'all' })).count, 3);
    await call('security_monitor_finding_update', { id: high, action: 'acknowledge' });
    await call('security_monitor_finding_update', { id: low, action: 'dismiss' });
    await call('security_monitor_finding_update', { id: high, action: 'note', note: 'looked at it' });
    assert.deepEqual((await call('security_monitor_findings_list', { status: 'open' })).findings.map((finding) => finding.rule), ['R4']);
    const detail = (await call('security_monitor_finding_get', { id: high })).finding;
    assert.equal(detail.status, 'acknowledged');
    assert.deepEqual(detail.notes.map((note) => [note.by, note.text]), [['ana', 'looked at it']]);
    const audit = (await call('security_monitor_audit_list', {})).entries;
    assert.deepEqual(audit.map((entry) => entry.action), ['finding.note', 'finding.dismiss', 'finding.acknowledge']);
    assert.ok(audit.every((entry) => entry.actor.id === 'sso:42' && entry.actor.name === 'ana'));
    await assert.rejects(call('security_monitor_finding_update', { id: high, action: 'note', note: '  ' }), (error) => error.code === 'bad_request');
    await assert.rejects(call('security_monitor_finding_update', { id: high, action: 'explode' }), (error) => error.code === 'bad_request');
    await assert.rejects(call('security_monitor_finding_update', { id: '9999', action: 'dismiss' }), (error) => error.code === 'not_found');
    await assert.rejects(call('security_monitor_finding_get', { id: 'x' }), (error) => error.code === 'invalid_finding');
    assert.equal((await call('security_monitor_audit_list', {})).entries.length, 3, 'a refused action leaves no audit row');
});

test('false positive decisions are audited, filterable, reversible, and survive repeated observations', async (t) => {
    const { core, call, clock } = await open(t);
    const input = { agent: 'AchillesIDE/dpuAgent', rule: 'R2', key: 'same', severity: 'high', title: 'T', at: clock.now() };
    const { id } = core.store.upsertFinding(input);
    await assert.rejects(call('security_monitor_finding_update', { id, action: 'false_positive' }, nonAdmin), { code: 'access_denied' });
    assert.equal(core.store.getFinding(id).status, 'open');
    assert.throws(() => findingUpdate({ id, action: 'false_positive' }, { store: core.store, actor: admin, now: clock.now, identity: () => ({ id: 'sso:42', name: 'ana' }), audit: () => { throw new Error('audit failed'); } }), /audit failed/);
    assert.equal(core.store.getFinding(id).status, 'open', 'audit failure rolls back the status');
    assert.equal(core.store.listAudit({}).length, 0);
    assert.equal((await call('security_monitor_finding_update', { id, action: 'false_positive' })).finding.status, 'false_positive');
    const audit = (await call('security_monitor_audit_list', { action: 'finding.false_positive' })).entries;
    assert.deepEqual(audit.map((entry) => [entry.actor.id, entry.actor.name, entry.subject]), [['sso:42', 'ana', id]]);
    clock.advance(1000);
    core.store.upsertFinding({ ...input, at: clock.now() });
    const saved = (await call('security_monitor_finding_get', { id })).finding;
    assert.deepEqual([saved.status, saved.count, saved.severity], ['false_positive', 2, 'high']);
    assert.deepEqual((await call('security_monitor_findings_list', { status: 'false_positive', severity: 'high' })).findings.map((item) => item.id), [id]);
    assert.equal((await call('security_monitor_findings_list', { status: 'open' })).count, 0);
    const status = (await call('security_monitor_status_get')).status;
    assert.equal(status.findings.false_positive, 1);
    assert.deepEqual(status.openFindings, { high: 0, medium: 0, low: 0 });
    assert.equal((await call('security_monitor_finding_update', { id, action: 'reopen' })).finding.status, 'open');
    assert.equal((await call('security_monitor_status_get')).status.openFindings.high, 1);
});

test('a false positive follows closed-finding event and retention rules', async (t) => {
    const { core, call, clock } = await open(t);
    const input = { agent: 'ploinky', rule: 'foreign-policy', key: 'policy', severity: 'high', title: 'T', event: 'one', reopen: true, at: clock.now() };
    const { id } = core.store.upsertFinding(input);
    await call('security_monitor_finding_update', { id, action: 'false_positive' });
    core.store.upsertFinding(input);
    assert.deepEqual([core.store.getFinding(id).status, core.store.getFinding(id).count], ['false_positive', 2]);
    core.store.upsertFinding({ ...input, event: 'two' });
    assert.deepEqual([core.store.getFinding(id).status, core.store.getFinding(id).count], ['open', 3]);
    await call('security_monitor_finding_update', { id, action: 'false_positive' });
    const keep = core.store.upsertFinding({ ...input, key: 'open' }).id;
    core.store.retain({ recordsDays: 1, countersDays: 1, gapsDays: 1, findingsDays: 1, auditDays: 1, evidenceDays: 1 }, clock.now() + 2 * 86400000);
    assert.equal(core.store.getFinding(id), null);
    assert.equal(core.store.getFinding(keep).status, 'open');
});

test('the stop button: the request is recorded before the call, the outcome after it, and none exists for the protected agents', async (t) => {
    const { core, call, clock } = await open(t);
    const raise = (agent, owner = { kind: 'agent', agent, canary: false }) => core.store.upsertFinding({ agent, rule: 'R2', key: agent, severity: 'high', title: 'T', owner, at: clock.now() }).id;
    const id = raise('AchillesIDE/dpuAgent');
    await assert.rejects(call('security_monitor_finding_update', { id, action: 'stop_outcome', outcome: 'disabled' }), (error) => error.code === 'no_stop_requested');
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    const requested = request.finding;
    assert.deepEqual([requested.stop.requestedBy, requested.stop.requestedAt, requested.stop.outcome], ['ana', clock.now(), null]);
    clock.advance(2000);
    await assert.rejects(call('security_monitor_finding_update', { id, action: 'stop_outcome', outcome: 'maybe' }), (error) => error.code === 'bad_request');
    const settled = (await call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId: request.requestId, outcome: 'stale_target', code: 'stale_target' })).finding;
    assert.deepEqual([settled.stop.outcome, settled.stop.outcomeAt, settled.stop.code], ['stale_target', clock.now(), 'stale_target']);
    assert.deepEqual((await call('security_monitor_audit_list', {})).entries.map((entry) => entry.action), ['finding.stop_outcome', 'finding.stop_requested']);
    for (const agent of ['AchillesIDE/explorer', 'AchillesIDE/userPersistoAgent', 'AchillesIDE/securityMonitorAgent', 'ploinky', 'unknown']) {
        await assert.rejects(call('security_monitor_finding_update', { id: raise(agent), action: 'stop_requested' }), (error) => error.code === 'stop_not_allowed', agent);
    }
    const canary = raise('AchillesIDE/gitAgent', { kind: 'agent', agent: 'AchillesIDE/gitAgent', canary: true });
    await assert.rejects(call('security_monitor_finding_update', { id: canary, action: 'stop_requested' }), (error) => error.code === 'stop_not_allowed');
    // A disabled outcome arms the "running again" check.
    const second = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    await call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId: second.requestId, outcome: 'disabled' });
    assert.equal(core.store.disabledStops().length, 1);
});

test('overlapping stops retain their own actor and cannot overwrite a later or observed result', async (t) => {
    const { core, call, clock } = await open(t);
    const other = actorFor({ sub: 'user:sso:43', actor: { kind: 'user', id: 'user:sso:43', roles: ['admin'] }, usr: { id: 'sso:43', username: 'bea', roles: ['admin'] } });
    const agent = 'AchillesIDE/dpuAgent';
    const owner = { kind: 'agent', agent, container: 'container', instance: 'instance', enableGeneration: '1' };
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'race', severity: 'high', title: 'T', owner, at: clock.now() }).id;
    const first = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    const second = await call('security_monitor_finding_update', { id, action: 'stop_requested' }, other);
    assert.notEqual(first.requestId, second.requestId);
    assert.deepEqual(second.finding.stop.target, owner);
    const outcome = (requestId, value) => ({ id, action: 'stop_outcome', requestId, outcome: value });
    await assert.rejects(call('security_monitor_finding_update', outcome(second.requestId, 'disabled')), { code: 'bad_request' });
    await assert.rejects(call('security_monitor_finding_update', outcome('00000000-0000-4000-8000-000000000000', 'disabled')), { code: 'bad_request' });
    await assert.rejects(call('security_monitor_finding_update', outcome(undefined, 'disabled')), { code: 'bad_request' });
    assert.equal((await call('security_monitor_finding_update', outcome(second.requestId, 'disabled'), other)).applied, true);
    assert.equal((await call('security_monitor_finding_update', outcome(first.requestId, 'stale_target'))).applied, false);
    assert.equal((await call('security_monitor_finding_update', outcome(second.requestId, 'refused'), other)).applied, false);
    assert.equal(core.store.getFinding(id).stop.outcome, 'disabled');
    const rows = core.store.listAudit({ action: 'finding.stop_outcome' });
    assert.deepEqual(rows.map((row) => [row.actor.id, row.detail.requestId, row.detail.applied]), [
        ['sso:43', second.requestId, false], ['sso:42', first.requestId, false], ['sso:43', second.requestId, true],
    ]);
    const third = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    const observed = { ...third.finding.stop, outcome: 'disabled', observed: 'no-programs', outcomeAt: clock.now(), resumedAt: clock.now() + 1 };
    core.store.setFindingStop(id, observed);
    assert.equal((await call('security_monitor_finding_update', outcome(third.requestId, 'refused'))).applied, false);
    assert.deepEqual(core.store.getFinding(id).stop, observed);
});

test('a late answer cannot overwrite the actual stream observation of a correlated request', async (t) => {
    const { core, call, clock, stream } = await open(t);
    const agent = 'AchillesIDE/dpuAgent';
    const prog = program(71, { agent, fingerprint: 'a'.repeat(64) });
    feed(core, [stream.firstHello(), stream.snapshot([prog])]);
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'observed-stop', severity: 'high', title: 'T', owner: prog.owner, at: clock.now() }).id;
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    clock.advance(2000);
    stream.set(clock.now());
    feed(core, [stream.snapshot([])]);
    const observed = core.store.getFinding(id).stop;
    assert.equal(observed.observed, 'no-programs');
    assert.equal(observed.requestId, request.requestId);
    assert.equal(core.store.listAudit({ action: 'finding.stop_observed' })[0].detail.requestId, request.requestId);
    const result = await call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId: request.requestId, outcome: 'refused' });
    assert.equal(result.applied, false);
    assert.deepEqual(core.store.getFinding(id).stop, observed);
});

// A9: the live shape. The target instance is replaced by another one; the page's stale_target (Ploinky's 409) and the
// monitor's observation race. `goneBeforeRequest` puts the replacement in the monitor's view before the request.
async function stopScenario(t, { goneBeforeRequest, beforeRequest = () => {}, answer = 'after' }) {
    const w = await open(t);
    const { core, call, clock, stream } = w;
    const agent = 'AchillesIDE/dpuAgent';
    const prog = program(71, { agent, fingerprint: 'a'.repeat(64) });
    const replacement = program(72, { agent, fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-2' } });
    const move = (ms) => { clock.advance(ms); stream.set(clock.now()); };
    feed(core, [stream.firstHello(), stream.snapshot([prog])]);
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'a9', severity: 'high', title: 'T', owner: prog.owner, at: clock.now() }).id;
    if (goneBeforeRequest) { move(500); feed(core, [stream.snapshot([replacement])]); }
    beforeRequest(w, move);
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    const stale = () => call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId: request.requestId, outcome: 'stale_target', code: 'stale_target' });
    let page;
    if (answer === 'before') page = await stale();
    move(152);
    feed(core, [stream.snapshot([replacement])]);
    if (answer === 'after') page = await stale();
    const stop = core.store.getFinding(id).stop;
    const running = core.store.listFindings({ rule: 'disabled-agent-running' });
    return { ...w, id, stop, running, page, request };
}

for (const answer of ['after', 'before', 'never']) {
    test(`A9: a stop whose target was already gone at the request is stale_target, never disabled (page answer: ${answer})`, async (t) => {
        const r = await stopScenario(t, { goneBeforeRequest: true, answer });
        assert.equal(r.request.finding.stop.targetAbsent, true);
        assert.equal(r.stop.outcome, 'stale_target');
        assert.equal(r.stop.resumedAt, undefined);
        assert.deepEqual(r.running, [], 'no running-again finding');
        if (answer !== 'never') assert.equal(r.page.applied, true, 'the page\'s own stale_target is accepted');
        assert.equal(r.stop.observed, answer === 'before' ? undefined : 'absent-at-request');
        const observedRows = r.core.store.listAudit({ action: 'finding.stop_observed' });
        assert.equal(observedRows.length, answer === 'before' ? 0 : 1);
        if (answer !== 'before') assert.deepEqual([observedRows[0].detail.outcome, observedRows[0].detail.observed, observedRows[0].detail.seen], ['stale_target', 'absent-at-request', 'new-instance']);
    });
}

test('A9: a target that was live at the request keeps today\'s result when it is replaced: disabled, and the new instance is a reappearance', async (t) => {
    const r = await stopScenario(t, { goneBeforeRequest: false, answer: 'never' });
    assert.equal(r.request.finding.stop.targetAbsent, undefined);
    assert.deepEqual([r.stop.outcome, r.stop.observed], ['disabled', 'new-instance']);
    assert.equal(r.running.length, 1);
    assert.equal(r.running[0].severity, 'high');
});

test('A9: absence is not proof when the monitor\'s view was not current at the request (stale stream, lost records)', async (t) => {
    const staleStream = await stopScenario(t, { goneBeforeRequest: true, answer: 'never', beforeRequest: ({ clock }) => clock.advance(20_000) });
    assert.equal(staleStream.request.finding.stop.targetAbsent, undefined);
    assert.deepEqual([staleStream.stop.outcome, staleStream.stop.observed], ['disabled', 'new-instance']);
    const lost = await stopScenario(t, { goneBeforeRequest: true, answer: 'never', beforeRequest: ({ core, stream }) => feed(core, [stream.gap({ reason: 'overrun', scope: 'all' })]) });
    assert.equal(lost.request.finding.stop.targetAbsent, undefined);
    assert.deepEqual([lost.stop.outcome, lost.stop.observed], ['disabled', 'new-instance']);
});

test('A9: switching monitoring off and on does not make a running target look absent', async (t) => {
    const { core, call, clock, stream } = await open(t);
    const agent = 'AchillesIDE/dpuAgent';
    const prog = program(71, { agent, fingerprint: 'a'.repeat(64) });
    feed(core, [stream.firstHello(), stream.snapshot([prog])]);
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'a9-switch', severity: 'high', title: 'T', owner: prog.owner, at: clock.now() }).id;
    await call('security_monitor_agent_monitoring_set', { agent, enabled: false });
    await call('security_monitor_agent_monitoring_set', { agent, enabled: true });
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    assert.equal(request.finding.stop.targetAbsent, undefined, 'unknown is not gone');
    // Ploinky really disabled it: the page's answer is lost and the next snapshot is empty.
    clock.advance(2000);
    stream.set(clock.now());
    feed(core, [stream.snapshot([])]);
    const stop = core.store.getFinding(id).stop;
    assert.deepEqual([stop.outcome, stop.observed], ['disabled', 'no-programs']);
});

test('A9: unchanged rules after an observation: no-programs stays disabled, a late disabled or another administrator is refused, and only an identical stale_target confirms', async (t) => {
    const { core, call, clock, stream } = await open(t);
    const other = actorFor({ sub: 'user:sso:43', actor: { kind: 'user', id: 'user:sso:43', roles: ['admin'] }, usr: { id: 'sso:43', username: 'bea', roles: ['admin'] } });
    const agent = 'AchillesIDE/dpuAgent';
    const prog = program(71, { agent, fingerprint: 'a'.repeat(64) });
    feed(core, [stream.firstHello(), stream.snapshot([prog])]);
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'a9-unchanged', severity: 'high', title: 'T', owner: prog.owner, at: clock.now() }).id;
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
    clock.advance(2000);
    stream.set(clock.now());
    feed(core, [stream.snapshot([])]);
    const observed = core.store.getFinding(id).stop;
    assert.deepEqual([observed.outcome, observed.observed], ['disabled', 'no-programs']);
    const outcome = (value) => ({ id, action: 'stop_outcome', requestId: request.requestId, outcome: value });
    assert.equal((await call('security_monitor_finding_update', outcome('disabled'))).applied, false);
    assert.equal((await call('security_monitor_finding_update', outcome('stale_target'))).applied, false, 'a stale_target does not replace a disabled observation');
    await assert.rejects(call('security_monitor_finding_update', outcome('stale_target'), other), { code: 'bad_request' });
    assert.deepEqual(core.store.getFinding(id).stop, observed);
});

test('agents: the list has Ploinky\'s row; the switch is audited, applied to the live state and offered to the Router', async (t) => {
    const { core, call, clock, stream } = await open(t);
    feed(core, [stream.snapshot([program(10, { fingerprint: 'a'.repeat(64) }), program(11, { agent: 'AchillesIDE/roboWorkAgent', fingerprint: 'b'.repeat(64) }), program(12, { agent: 'ploinky', fingerprint: 'c'.repeat(64) })])]);
    const list = (await call('security_monitor_agents_list')).agents;
    assert.deepEqual(list.map((row) => [row.agent, row.kind, row.mode, row.monitoring.enabled, row.knownPrograms, row.learning.state]), [
        ['AchillesIDE/explorer', 'agent', 'strict', true, 1, 'learning'],
        ['AchillesIDE/roboWorkAgent', 'agent', 'relaxed', true, 1, 'learning'],
        ['ploinky', 'ploinky', 'strict', true, 1, 'learning'],
    ]);
    const off = await call('security_monitor_agent_monitoring_set', { agent: 'AchillesIDE/roboWorkAgent', enabled: false });
    assert.equal(off.changed, true);
    assert.equal(off.policy.state, 'pending', 'no Router here: the change is stored and sent when the stream opens');
    assert.deepEqual([off.agent.monitoring.enabled, off.agent.monitoring.offBy, off.agent.monitoring.offSince], [false, 'ana', clock.now()]);
    assert.equal(core.processor.status().live, 2, 'the live programs of the agent were forgotten');
    assert.deepEqual(core.store.offAgents(), ['AchillesIDE/roboWorkAgent']);
    assert.equal((await call('security_monitor_agent_monitoring_set', { agent: 'AchillesIDE/roboWorkAgent', enabled: false })).changed, false);
    await assert.rejects(call('security_monitor_agent_monitoring_set', { agent: 'ploinky', enabled: false }), (error) => error.code === 'no_switch');
    await assert.rejects(call('security_monitor_agent_monitoring_set', { agent: 'not an agent', enabled: false }), (error) => error.code === 'invalid_agent');
    await assert.rejects(call('security_monitor_agent_monitoring_set', { agent: 'a/b', enabled: 'no' }), (error) => error.code === 'bad_request');
    // An agent the monitor has not seen yet can be switched off ahead of time.
    await call('security_monitor_agent_monitoring_set', { agent: 'New/agent', enabled: false });
    assert.deepEqual(core.store.offAgents(), ['AchillesIDE/roboWorkAgent', 'New/agent']);
    assert.deepEqual((await call('security_monitor_audit_list', { action: 'agent.monitoring_off' })).entries.map((entry) => entry.subject), ['New/agent', 'AchillesIDE/roboWorkAgent']);
});

test('agents: mode, exceptions and the R6 switch are validated and audited; learn again opens one window', async (t) => {
    const { core, call, clock } = await open(t);
    const agent = 'AchillesIDE/explorer';
    const set = (args) => call('security_monitor_agent_mode_set', { agent, ...args });
    assert.equal((await set({ mode: 'relaxed', exceptions: ['R7', 'R2', 'R7'], r6Enabled: false })).agent.mode, 'relaxed');
    const row = core.store.getAgent(agent);
    assert.deepEqual([row.mode, row.exceptions, row.r6Enabled], ['relaxed', ['R2', 'R7'], false]);
    await assert.rejects(set({ mode: 'lax' }), (error) => error.code === 'bad_request');
    await assert.rejects(set({ exceptions: ['R99'] }), (error) => error.code === 'invalid_exceptions');
    await assert.rejects(set({}), (error) => error.code === 'bad_request');
    await assert.rejects(set({ r6Enabled: 'off' }), (error) => error.code === 'bad_request');
    const again = (await call('security_monitor_agent_learn_again', { agent })).agent;
    assert.equal(again.learning.state, 'learning');
    assert.equal(again.learning.until, clock.now() + 60 * 60_000);
    assert.equal(core.store.getAgent(agent).learningReason, 'admin-learn-again');
    const trail = (await call('security_monitor_audit_list', {})).entries.map((entry) => entry.action);
    assert.deepEqual(trail, ['agent.learn_again', 'agent.mode_set']);
    // The mode is what the pipeline uses at once.
    assert.equal(core.processor.agents.get(agent).mode, 'relaxed');
});

test('programs: the normal list is shown with first-seen dates and an entry can be removed, and is then judged again', async (t) => {
    const { core, call, clock, stream } = await open(t);
    const agent = 'AchillesIDE/explorer';
    feed(core, [stream.snapshot([program(10, { name: 'tool', exe: '/opt/tool', fingerprint: 'a'.repeat(64) }), program(11, { name: 'other', exe: '/opt/other', fingerprint: 'b'.repeat(64) })])]);
    const listed = await call('security_monitor_programs_list', { agent });
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.programs.map((entry) => [entry.name, entry.exePath, entry.exeSha256, entry.firstSeenAt]), [['tool', '/opt/tool', 'a'.repeat(64), clock.now()], ['other', '/opt/other', 'b'.repeat(64), clock.now()]]);
    const removed = await call('security_monitor_program_remove', { agent, key: listed.programs[0].key });
    assert.equal(removed.removed.name, 'tool');
    assert.equal(core.processor.known.count(agent), 1);
    assert.equal((await call('security_monitor_programs_list', { agent })).total, 1);
    await assert.rejects(call('security_monitor_program_remove', { agent, key: listed.programs[0].key }), (error) => error.code === 'not_found');
    assert.equal((await call('security_monitor_audit_list', { action: 'program.remove' })).entries[0].detail.name, 'tool');
    await assert.rejects(call('security_monitor_programs_list', { agent: 'bad' }), (error) => error.code === 'invalid_agent');
    await assert.rejects(call('security_monitor_programs_list', { agent, limit: 0 }), (error) => error.code === 'bad_request');
});

test('settings: defaults, validation, the page\'s whole-form update, private-home scanning, and an audit row for what changed', async (t) => {
    const { core, call } = await open(t);
    const defaults = (await call('security_monitor_settings_get')).settings;
    assert.equal(defaults.learningWindowHours, 24);
    assert.deepEqual(defaults.retention, { recordsDays: 30, countersDays: 30, gapsDays: 403, findingsDays: 403, auditDays: 403, evidenceDays: 90 });
    assert.deepEqual([defaults.ai.model, defaults.ai.dailyBudget, defaults.knownBad, defaults.privateHomeScan], [null, 200, [], {}]);
    const sha = 'AB'.repeat(32);
    const updated = await call('security_monitor_settings_update', {
        ai: { model: null }, learningWindowHours: 0.5,
        retention: { recordsDays: 10 }, knownBad: [sha], privateHomeScan: { 'AchillesIDE/roboWorkAgent': true },
    });
    assert.equal('email' in updated.settings, false, 'no e-mail settings');
    assert.equal(updated.settings.learningWindowHours, 0.5);
    assert.equal(updated.settings.retention.recordsDays, 10);
    assert.equal(updated.settings.retention.countersDays, 30);
    assert.deepEqual(updated.settings.knownBad, [sha.toLowerCase()]);
    assert.deepEqual(updated.settings.privateHomeScan, { 'AchillesIDE/roboWorkAgent': true });
    assert.deepEqual(core.store.privateHomeAgents(), ['AchillesIDE/roboWorkAgent']);
    assert.equal(updated.policy.state, 'pending');
    assert.equal(core.processor.settings.learningWindowHours, 0.5, 'in force at once');
    assert.equal(core.store.readSettings().learningWindowHours, 0.5, 'and kept');
    const entry = (await call('security_monitor_audit_list', { action: 'settings.update' })).entries[0];
    assert.ok(entry.detail.changed.includes('learningWindowHours') && entry.detail.changed.includes('privateHomeScan:AchillesIDE/roboWorkAgent:on'));
    // The map names the agents whose choice changes (the page sends only those): a second agent is switched on and the
    // first stays on, an empty map changes nothing, and `false` switches one off.
    const both = await call('security_monitor_settings_update', { privateHomeScan: { 'AchillesIDE/gitAgent': true } });
    assert.deepEqual(both.settings.privateHomeScan, { 'AchillesIDE/gitAgent': true, 'AchillesIDE/roboWorkAgent': true });
    assert.deepEqual((await call('security_monitor_settings_update', { privateHomeScan: {} })).settings.privateHomeScan, both.settings.privateHomeScan);
    await call('security_monitor_settings_update', { privateHomeScan: { 'AchillesIDE/gitAgent': false } });
    const second = await call('security_monitor_settings_update', { privateHomeScan: { 'AchillesIDE/roboWorkAgent': false } });
    assert.deepEqual(second.settings.privateHomeScan, {});
    for (const bad of [{ learningWindowHours: 0 }, { learningWindowHours: '5' }, { retention: { nope: 1 } }, { retention: { recordsDays: 0 } }, { knownBad: ['abc'] },
        { email: { recipients: ['admin@example.com'] } }, { email: {} }, { ai: { model: 'a b' } }, { unknown: 1 }, { privateHomeScan: { 'bad': true } }, { privateHomeScan: { 'a/b': 'yes' } }]) {
        await assert.rejects(call('security_monitor_settings_update', bad), (error) => ['invalid_settings', 'invalid_agent', 'bad_request'].includes(error.code), JSON.stringify(bad));
    }
    assert.equal(core.processor.settings.learningWindowHours, 0.5, 'a refused update changes nothing');
    const noChange = await call('security_monitor_settings_update', { learningWindowHours: 0.5 });
    assert.deepEqual(noChange.changed, []);
});

test('a tool call through the dispatcher script, the local socket and the core reaches the store and comes back', async (t) => {
    const directory = await tempDir(t);
    const socket = path.join(directory, 'run', 'core.sock');
    // The tool scripts hold the administrator secret (A5); the scanner holds the internal one.
    const secret = 'integration-admin-secret';
    const internalSecret = 'integration-internal-secret';
    const { core } = await open(t, { socketPath: socket, adminSecret: secret, internalSecret });
    core.store.upsertFinding({ agent: 'AchillesIDE/dpuAgent', rule: 'R2', key: 'k', severity: 'high', title: 'Program runs from a temporary directory', at: 5 });
    const run = (envelope) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(agentRoot, 'tools', 'security_monitor_tool.mjs')], {
            env: { ...process.env, TOOL_NAME: 'security_monitor_findings_list', PLOINKY_INVOCATION_AUTH_MODULE: pathToFileURL(sharedInvocationAuth).href, [IPC_SOCKET_ENV]: socket, [IPC_SECRET_ENV]: secret },
            stdio: ['pipe', 'pipe', 'inherit'],
        });
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, payload: JSON.parse(out) }));
        child.stdin.end(JSON.stringify(envelope));
    });
    const tool = 'security_monitor_findings_list';
    const ok = await run({ tool, input: { status: 'open' }, metadata: { invocation: grant({ tool, sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } }) } });
    assert.equal(ok.code, 0);
    assert.equal(ok.payload.ok, true);
    assert.deepEqual(ok.payload.findings.map((finding) => [finding.agent, finding.rule]), [['AchillesIDE/dpuAgent', 'R2']]);
    const denied = await run({ tool, input: {}, metadata: { invocation: grant({ tool, sub: 'user:local:admin', actor: { kind: 'user', id: 'user:local:admin', roles: ['user'] } }) } });
    assert.equal(denied.payload.error, 'access_denied');
    // The core's administrator check refuses an actor that is not shaped as a verified administrator (here: no invocation
    // actor), whoever sends it. It is a shape check, not a proof (A4): see the next assertions.
    const malformed = await callIpc(socket, { id: 1, op: tool, args: {}, actor: { kind: 'user', user: { id: 'x', roles: ['admin'] } } }, { secret });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.error.code, 'access_denied');
    // The boundary is the secret: a process that holds the administrator secret is trusted to forward a verified actor, and
    // the core cannot tell a well-formed forged administrator actor from a real one. Only the AgentServer and its tool
    // scripts hold that secret; the notifier and the scanner hold the internal one, which reaches no tool.
    const forged = { kind: 'user', user: { id: 'x', username: 'x', roles: ['admin'] }, invocation: { subject: 'x', tool, actor: { kind: 'user', roles: ['admin'] } } };
    const trusted = await callIpc(socket, { id: 2, op: tool, args: {}, actor: forged }, { secret });
    assert.equal(trusted.ok, true, 'a holder of the administrator secret is trusted');
    const internalHolder = await callIpc(socket, { id: 3, op: tool, args: {}, actor: forged }, { secret: internalSecret });
    assert.equal(internalHolder.ok, false);
    assert.equal(internalHolder.error.code, 'access_denied', 'the internal secret never reaches a tool, whatever actor it names');
});

test('the context the core gives an operation carries what the Phase 6 operations ask of it: the finding, saving it, the chosen model', async (t) => {
    const probes = [];
    const { core, call, clock } = await open(t, {
        extraOps: {
            security_monitor_probe: async (_args, ctx) => {
                const id = ctx.store.upsertFinding({ agent: 'AchillesIDE/dpuAgent', rule: 'R4', key: 'k', severity: 'medium', title: 'T', at: ctx.now() }).id;
                const before = ctx.getFinding(id);
                ctx.saveFinding({ ...before, severity: 'high', ai: { risk: 'high', explanation: 'x' } });
                probes.push({ before, after: ctx.getFinding(id), model: ctx.getAiTarget(), actor: ctx.actor.user.username, clock: ctx.now() });
                await ctx.audit(ctx.actor, 'probe', { subject: id });
                return {};
            },
        },
    });
    await call('security_monitor_probe');
    assert.deepEqual([probes[0].before.severity, probes[0].after.severity, probes[0].after.ai.risk, probes[0].model, probes[0].actor, probes[0].clock], ['medium', 'high', 'high', null, 'ana', clock.now()]);
    assert.equal(core.store.listAudit({ action: 'probe' })[0].actor.name, 'ana');
});
