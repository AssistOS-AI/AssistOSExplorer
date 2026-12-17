// The integration step: a record flows from a fake Router stream through the processor to a stored finding, and an AI stub
// that raises a Medium finding to High is audited. Rules and baseline are the real modules. E-mail alerts are deferred (owner
// decision 2026-12-11): the notifier is not wired, so these tests no longer drive it; its own module tests stay.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { HEALTH_RULES, STOP_GRACE_MS } from '../lib/processor.mjs';
import { createFakeClock } from '../lib/notifier/testing.mjs';
import { OPS, accessOf } from '../lib/ops/index.mjs';
import { scannerOps } from '../lib/ops/scanner.mjs';
import * as rules from '../lib/rules.mjs';
import { databasePath } from '../lib/settings.mjs';
import { startCore } from '../server/core.mjs';
import { createSigner, startFakeRouter, until } from './fakeRouter.mjs';
import { routerView } from './fixtureHelpers.mjs';
import { grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const SELF = 'AchillesIDE/securityMonitorAgent';
const AGENT = 'AchillesIDE/gitAgent';
import { catalog, models, pair, robot, target } from './robotFixtures.mjs';
const FAST = { initialMs: 10, maxMs: 40, throttledMs: 40, reconnectMs: 5 };
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const internal = { kind: 'internal', name: 'scanner' };

// A fixed start time for the injected clock of the core and the records.
const NOTIFIER_START = Date.UTC(2026, 11, 11, 10, 0, 0);

async function openCore(t, { aiAdapters, router = null, socket = false, now } = {}) {
    const directory = await tempDir(t);
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: `agent:${SELF}`, ...(router ? router.env : {}) };
    const secret = 'integration-secret';
    const socketPath = socket ? path.join(directory, 'core.sock') : undefined;
    const core = await startCore({
        env, rules, baseline, timers: false, startStream: false, backoff: FAST, streamOptions: { idleTimeoutMs: 5000 },
        ...(router ? { signImpl: createSigner().sign } : {}),
        ...(socket ? { socketPath, secret } : {}),
        ...(aiAdapters ? { aiAdapters } : {}), ...(now ? { now } : {}),
    });
    t.after(() => core.stop());
    const call = (op, args = {}, actor = admin) => core.dispatch({ op, args, actor });
    return { core, call, directory, socket: socketPath, secret };
}

test('a program the stream reports flows through the processor into a finding, and replays and repeats change nothing but the count', async (t) => {
    // One injected clock for the core and the records: nothing here reads the real time of day.
    const clock = createFakeClock(NOTIFIER_START);
    const stream = createStream({ at: clock.now() });
    const parent = program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: 's'.repeat(64) });
    const miner = { ...program(6, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'b'.repeat(64) }), ppid: 5 };
    const records = [stream.firstHello(), stream.snapshot([parent]), stream.started(miner)];
    const streams = [];
    const router = await startFakeRouter(t, {
        onStream: (open) => {
            streams.push(open);
            // The Router replays from five records before the cursor, as the first connection ends.
            open.send(...routerView(records, open.cursor, { overlap: 5 }));
        },
    });
    const { core, call } = await openCore(t, { router, socket: true, now: clock.now });
    core.client.start();
    await until(() => core.processor.cursor?.seq >= records.at(-1).s, { label: 'the records' });
    // Stored: one High finding of the right rule for the right agent, with what the AI input reads.
    const [finding] = (await call('security_monitor_findings_list', {})).findings;
    assert.deepEqual([finding.rule, finding.severity, finding.agent, finding.status, finding.count], ['R3', 'high', AGENT, 'open', 1]);
    assert.deepEqual(finding.context.parents, ['sh']);
    assert.ok(finding.context.matchedRules.some((hit) => hit.rule === 'R3'));

    // No e-mail state: the status says nothing of a notifier and the finding carries no e-mail delivery state.
    const status = (await call('security_monitor_status_get')).status;
    assert.equal('email' in status || 'notifier' in status, false);
    assert.equal(status.openFindings.high, 1);
    assert.equal('email' in finding, false);

    // The connection drops and the Router replays: duplicates are dropped, and more passes send nothing more.
    streams[0].end();
    await until(() => router.streams >= 2, { label: 'the reconnection' });
    await until(() => core.processor.status().duplicates >= 1, { label: 'the replayed records' });
    // The same program again (another process): the count goes up and no second finding is made.
    const again = { ...program(7, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'b'.repeat(64) }), ppid: 5 };
    streams[1].send(stream.started(again));
    await until(() => core.store.getFinding(finding.id).count === 2, { label: 'the repeat' });
    assert.equal(core.store.countFindings(), 1);
});

test('the internal operations are the scanner\'s only: every one refuses an administrator, every tool refuses an internal caller, and the notifier\'s operations are unknown', async (t) => {
    const { core, call } = await openCore(t);
    const internalNames = Object.keys(OPS).filter((name) => !name.startsWith('security_monitor_'));
    const scannerInternal = Object.keys(scannerOps).filter((name) => !name.startsWith('security_monitor_'));
    assert.deepEqual([...internalNames].sort(), [...scannerInternal].sort(), 'the internal operations are exactly the scanner\'s');
    for (const name of scannerInternal) {
        assert.equal(accessOf(name), 'internal', name);
        await assert.rejects(call(name, {}, admin), { code: 'access_denied' }, `${name} for an administrator`);
        await assert.rejects(call(name, {}, null), { code: 'access_denied' }, `${name} for nobody`);
        await assert.rejects(call(name, {}, { kind: 'internal', name: '' }), { code: 'access_denied' }, `${name} for an unnamed caller`);
    }
    for (const name of Object.keys(OPS).filter((op) => op.startsWith('security_monitor_'))) {
        assert.equal(accessOf(name), 'admin', name);
        await assert.rejects(core.dispatch({ op: name, args: {}, actor: internal }), { code: 'access_denied' }, `${name} for an internal caller`);
    }
    // The notifier's operations and its admin tool are not registered: unknown, for every caller.
    for (const name of ['notify_findings_new', 'notify_findings_high', 'notify_outbox_insert', 'notify_settings', 'security_monitor_notify_status']) {
        assert.equal(Object.hasOwn(OPS, name), false, name);
        await assert.rejects(core.dispatch({ op: name, args: {}, actor: name.startsWith('security_monitor_') ? admin : internal }), { code: 'unknown_operation' }, name);
    }
    await assert.rejects(call('security_monitor_ai_opinion_request', { id: 5 }), { code: 'bad_request' });
});

test('the AI second opinion raises a Medium finding to High, and the raise is audited; the AI never lowers a severity', async (t) => {
    const prompts = [];
    let answer = { risk: 'high', explanation: 'Looks like a dropper.' };
    let gate = Promise.resolve();
    const aiAdapters = {
        ...catalog,
        callModel: async ({ robotId, codingAgent, model, prompt }) => { assert.deepEqual({ robotId, codingAgent, model }, target); prompts.push(prompt); await gate; return JSON.stringify(answer); },
    };
    // One injected clock for the core (and so the AI budget day) and the records.
    const testClock = createFakeClock(NOTIFIER_START);
    const { core, call } = await openCore(t, { aiAdapters, now: testClock.now });
    const stream = createStream({ at: testClock.now() });
    const feed = (...records) => core.processor.processBatch(asItems(records));
    assert.deepEqual(await call('security_monitor_ai_models_list'), { robots: [robot] });
    assert.deepEqual(await call('security_monitor_ai_models_list', pair), { models });
    for (const ai of [{ model: 'plain-name' }, { ...target, robotId: 'missing' }, { ...target, model: 'missing' }]) {
        await assert.rejects(call('security_monitor_settings_update', { ai }), { code: 'invalid_settings' });
    }
    assert.deepEqual((await call('security_monitor_settings_update', { ai: target })).settings.ai, { ...target, dailyBudget: 200 });
    assert.deepEqual((await call('security_monitor_settings_get')).settings.ai, { ...target, dailyBudget: 200 });
    assert.deepEqual((await call('security_monitor_settings_update', { ai: target })).changed, []);
    // An agent that has learned its shell; a new program in it is then a Medium finding.
    const shell = program(5, { agent: AGENT, name: 'sh', exe: '/usr/bin/sh', fingerprint: 's'.repeat(64) });
    feed(stream.snapshot([shell]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    assert.equal(core.store.countFindings(), 0);
    let release;
    gate = new Promise((resolve) => { release = resolve; });
    feed(stream.started({ ...program(6, { agent: AGENT, name: 'newtool', exe: '/usr/bin/newtool', fingerprint: 'c'.repeat(64) }), ppid: 5 }));
    const [medium] = core.store.listFindings({ rule: 'new-program' });
    assert.equal(medium.severity, 'medium');
    await until(() => prompts.length === 1, { label: 'the call to the model' });
    // While the opinion is out, the finding is still Medium and the status counts it as such.
    assert.equal(core.store.getFinding(medium.id).severity, 'medium');
    assert.deepEqual((await call('security_monitor_status_get')).status.openFindings, { high: 0, medium: 1, low: 0 });
    release();
    await core.aiIdle();
    const raised = core.store.getFinding(medium.id);
    assert.deepEqual([raised.severity, raised.ai.status, raised.ai.raised, raised.ai.previousSeverity, raised.ai.explanation], ['high', 'ok', true, 'medium', 'Looks like a dropper.']);
    assert.equal(core.store.listAudit({ action: 'finding.ai_raise' })[0].detail.to, 'high');
    // What the model was shown: the program, its parents and the matching rule; never the owner's identity.
    assert.match(prompts[0], /newtool/);
    assert.match(prompts[0], /"parents":\["sh"\]/);
    assert.match(prompts[0], /new-program/);
    assert.equal(/inst-1|ploinky_AchillesIDE|instance|enableGeneration/.test(prompts[0]), false, 'no identity of the container reaches the model');
    assert.deepEqual((await call('security_monitor_status_get')).status.openFindings, { high: 1, medium: 0, low: 0 }, 'the raise shows in the alert counts');

    // The same program again: a repeat is not a new finding and costs no call.
    feed(stream.started({ ...program(7, { agent: AGENT, name: 'newtool', exe: '/usr/bin/newtool', fingerprint: 'c'.repeat(64) }), ppid: 5 }));
    await core.aiIdle();
    assert.equal(prompts.length, 1);
    assert.equal(core.store.getFinding(medium.id).count, 2);

    // A High finding is never put to the model (plan 4.3: only unclear findings): the miner's R3 costs no call, its Medium
    // "new program" finding does. "Low" for a Medium finding changes nothing.
    answer = { risk: 'low', explanation: 'Probably a build tool.' };
    feed(stream.started({ ...program(8, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'd'.repeat(64) }), ppid: 5 }));
    await core.aiIdle();
    const [miner] = core.store.listFindings({ rule: 'R3' });
    assert.deepEqual([miner.severity, miner.ai], ['high', null], 'a High finding is not asked about');
    assert.equal(prompts.length, 2, 'one call for the Medium finding of the miner, none for the High one');
    assert.equal(core.store.aiCallsOn(new Date(testClock.now()).toISOString().slice(0, 10)), 2, 'High findings do not consume the budget');
    const minerNew = core.store.listFindings({ rule: 'new-program' }).find((finding) => finding.program.name === 'xmrig');
    assert.deepEqual([minerNew.severity, minerNew.ai.risk, minerNew.ai.raised], ['medium', 'low', false]);
    // An administrator who asks by hand about a High finding is told it is already High: no model call, no budget, no write.
    const byHandHigh = await call('security_monitor_ai_opinion_request', { id: miner.id });
    assert.deepEqual([byHandHigh.ok, byHandHigh.already_high, byHandHigh.finding.severity, byHandHigh.finding.ai, core.store.getFinding(miner.id).severity], [true, true, 'high', null, 'high']);
    const callsBeforeBudget = prompts.length;
    assert.equal(callsBeforeBudget, 2);

    // A budget changed in the settings applies to the next call, without a restart; an unavailable opinion is marked.
    await call('security_monitor_settings_update', { ai: { dailyBudget: 0 } });
    feed(stream.started({ ...program(9, { agent: AGENT, name: 'other', exe: '/usr/bin/other', fingerprint: 'e'.repeat(64) }), ppid: 5 }));
    await core.aiIdle();
    const other = core.store.listFindings({ rule: 'new-program' }).find((finding) => finding.program.name === 'other');
    assert.deepEqual([other.severity, other.ai.status, other.ai.reason], ['medium', 'unavailable', 'budget-exhausted']);
    assert.equal(prompts.length, callsBeforeBudget, 'no call was made');
    // The tool asks for an opinion by hand: the same budget applies.
    const byHand = await call('security_monitor_ai_opinion_request', { id: other.id });
    assert.deepEqual([byHand.ok, byHand.finding.ai.reason], [false, 'budget-exhausted']);
});

test('with no model selected nothing is asked of the model, and a stop does not wait for a call that hangs and writes nothing afterwards', async (t) => {
    let calls = 0;
    let aborted = false;
    const aiAdapters = {
        ...catalog,
        callModel: ({ signal }) => { calls += 1; return new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); })); },
    };
    const directory = await tempDir(t);
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: `agent:${SELF}` };
    const core = await startCore({ env, rules, baseline, timers: false, startStream: false, aiAdapters });
    const stream = createStream({ at: Date.now() });
    core.processor.agents.ensure(AGENT, stream.at);
    core.processor.agents.update(AGENT, { firstSeen: 1, learningUntil: 0 });
    core.processor.processBatch(asItems([stream.started(program(6, { agent: AGENT, name: 'first', exe: '/usr/bin/first', fingerprint: 'c'.repeat(64) }))]));
    await core.aiIdle();
    assert.equal(calls, 0, 'off until a model is selected');
    await core.dispatch({ op: 'security_monitor_settings_update', args: { ai: target }, actor: admin });
    core.processor.processBatch(asItems([stream.started(program(7, { agent: AGENT, name: 'second', exe: '/usr/bin/second', fingerprint: 'd'.repeat(64) }))]));
    await until(() => calls === 1, { label: 'the hanging call' });
    const started = Date.now();
    await core.stop();
    assert.ok(Date.now() - started < 3000, 'the stop does not wait for the model');
    assert.equal(aborted, true);
    // Nothing was written by the call that was cut off.
    const { openStore } = await import('../lib/store.mjs');
    const store = openStore({ path: databasePath(env) });
    t.after(() => store.close());
    assert.equal(store.listFindings({ rule: 'new-program' }).every((finding) => finding.ai === null), true);
});

test('core restart re-judges the programs that are running once: the count of a finding goes up by one (known limit, not fixed in this version)', async (t) => {
    const directory = await tempDir(t);
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: `agent:${SELF}` };
    const stream = createStream({ at: Date.now() });
    const bad = program(6, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'b'.repeat(64) });
    const snapshot = stream.snapshot([bad]);
    const first = await startCore({ env, rules, baseline, timers: false, startStream: false });
    first.processor.processBatch(asItems([snapshot]));
    assert.equal(first.store.listFindings({ rule: 'R3' })[0].count, 1);
    await first.stop();
    const second = await startCore({ env, rules, baseline, timers: false, startStream: false });
    t.after(() => second.stop());
    // The next snapshot lists the same running program: its table was lost with the process, so it is judged again.
    second.processor.processBatch(asItems([stream.snapshot([bad])]));
    assert.equal(second.store.listFindings({ rule: 'R3' })[0].count, 2);
});

test('a disabled agent that comes back raises a High finding, which opens again as a new occurrence each time it recurs', async (t) => {
    const clock = createFakeClock(Date.UTC(2026, 11, 11, 10, 0, 0));
    const { core, call } = await openCore(t, { now: clock.now });
    const stream = createStream({ at: clock.now() });
    core.processor.processBatch(asItems([stream.started({ ...program(6, { agent: AGENT, name: 'xmrig', exe: '/usr/bin/xmrig', fingerprint: 'b'.repeat(64) }) })]));
    const [miner] = core.store.listFindings({ rule: 'R3' });
    const firstStop = await call('security_monitor_finding_update', { id: miner.id, action: 'stop_requested' });
    await call('security_monitor_finding_update', { id: miner.id, action: 'stop_outcome', requestId: firstStop.requestId, outcome: 'disabled' });
    // The agent is seen again after the grace time.
    clock.advance(STOP_GRACE_MS + 1000);
    stream.set(clock.now());
    core.processor.processBatch(asItems([stream.started(program(9, { agent: AGENT, name: 'back', exe: '/usr/bin/back', fingerprint: 'e'.repeat(64) }))]));
    const [again] = core.store.listFindings({ rule: HEALTH_RULES.runningAgain });
    assert.deepEqual([again.severity, again.agent], ['high', AGENT]);

    // The administrator dismisses it, stops the agent again, and it comes back again: a new occurrence of the same finding.
    await call('security_monitor_finding_update', { id: again.id, action: 'dismiss' });
    const secondStop = await call('security_monitor_finding_update', { id: miner.id, action: 'stop_requested' });
    clock.advance(1000);
    await call('security_monitor_finding_update', { id: miner.id, action: 'stop_outcome', requestId: secondStop.requestId, outcome: 'disabled' });
    clock.advance(STOP_GRACE_MS + 1000);
    stream.set(clock.now());
    core.processor.processBatch(asItems([stream.started(program(10, { agent: AGENT, name: 'back-again', exe: '/usr/bin/back2', fingerprint: 'f'.repeat(64) }))]));
    const reopened = core.store.getFinding(again.id);
    assert.deepEqual([reopened.status, reopened.count], ['open', 2]);
    assert.notEqual(reopened.event, again.event, 'a new occurrence');
});

// Removed with the e-mail wiring (owner decision 2026-12-11): 'a finding reopened by a new event with a lower severity goes
// into the next summary, not into an alert' drove the notifier through the core only; the notify_at guarantee it relied on is
// kept and asserted at store level (reopen.test.mjs, fixCoreAccess.test.mjs N3).

test('AI requests that do not fit in the queue are counted, and the count is in the status', async (t) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const aiAdapters = { ...catalog, callModel: async () => { await gate; return JSON.stringify({ risk: 'low', explanation: 'fine' }); } };
    const { core, call } = await openCore(t, { aiAdapters });
    await call('security_monitor_settings_update', { ai: target });
    const stream = createStream({ at: Date.now() });
    core.processor.agents.ensure(AGENT, stream.at);
    core.processor.agents.update(AGENT, { firstSeen: 1, learningUntil: 0 });
    assert.equal((await call('security_monitor_status_get')).status.ai.dropped, 0);
    // 130 never-seen programs: one is being worked on, 100 wait, the rest are dropped.
    const records = Array.from({ length: 130 }, (_, index) => stream.started(program(100 + index, { agent: AGENT, name: `tool${index}`, exe: `/usr/bin/tool${index}`, fingerprint: index.toString(16).padStart(64, '0') })));
    core.processor.processBatch(asItems(records.slice(0, 1)));
    await until(() => core.store.countFindings() === 1);
    core.processor.processBatch(asItems(records.slice(1)));
    const status = (await call('security_monitor_status_get')).status;
    assert.equal(status.ai.dropped, 129 - 100);
    assert.ok(status.banners.some((banner) => banner.code === 'ai-queue-dropped'));
    release();
    await core.aiIdle();
    assert.equal(core.store.listFindings({ limit: 500 }).filter((finding) => finding.ai !== null).length, 101, 'the ones that fit were asked');
});

test('automatic opinions leave scan and fingerprint infrastructure failures out of the queue', async (t) => {
    const prompts = [];
    const stream = createStream({ at: NOTIFIER_START });
    const aiAdapters = { ...catalog, callModel: async ({ prompt }) => {
        prompts.push(prompt);
        return JSON.stringify({ risk: 'low', explanation: 'No further signs.' });
    } };
    const { core, call } = await openCore(t, { aiAdapters, now: () => stream.at });
    await call('security_monitor_settings_update', { ai: { ...target, dailyBudget: 2 } });
    const known = Array.from({ length: 110 }, (_, i) => program(i + 1, {
        agent: `${AGENT}${i % 19}`, name: `tool${i}`, exe: `/usr/bin/tool${i}`, fingerprint: i.toString(16).padStart(64, '0'),
    }));
    core.processor.processBatch(asItems([stream.snapshot(known)]));
    for (const agent of new Set(known.map(item => item.owner.agent))) core.processor.agents.update(agent, { learningUntil: 0 });
    const fingerprint = { unavailable: 'restricted', reason: 'mount origin could not be verified' };
    const unavailable = known.map((item, i) => stream.started({ ...item, pid: i + 1000, exe: { ...item.exe, fingerprint } }));
    core.processor.processBatch(asItems(unavailable));
    await core.aiIdle();
    const failures = core.store.listFindings({ rule: 'scan-refused', limit: 500 });
    assert.equal(failures.length, 110);
    assert.equal(core.store.listFindings({ rule: 'program-unverifiable', limit: 500 }).length, 110);
    assert.ok(core.store.listFindings({ limit: 500 }).every(f => f.ai === null));
    assert.equal(prompts.length, 0);
    assert.equal(core.store.aiCallsOn('2026-12-11'), 0);
    assert.equal((await call('security_monitor_status_get')).status.ai.dropped, 0);
    // The same program can still warrant an independent behavior alert.
    const newTool = program(5000, {
        agent: `${AGENT}0`, name: 'newtool', exe: '/usr/bin/newtool', exeExtra: { fingerprint },
        script: { status: 'exited-before-read', path: '/code/start.sh' },
    });
    core.processor.processBatch(asItems([stream.started(newTool)]));
    await core.aiIdle();
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /new-program/);
    assert.equal(core.store.listFindings({ rule: 'scan-unavailable' })[0].ai, null);
    await call('security_monitor_ai_opinion_request', { id: failures[0].id });
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /scan-refused/);
    assert.equal(core.store.aiCallsOn('2026-12-11'), 2);
});

test('a newly available fingerprint still warrants review, while private-location scan policy does not', async (t) => {
    const stream = createStream({ at: NOTIFIER_START });
    const prompts = [];
    const aiAdapters = { ...catalog, callModel: async ({ prompt }) => {
        prompts.push(prompt);
        return JSON.stringify({ risk: 'medium', explanation: 'Review the change.' });
    } };
    const { core, call } = await openCore(t, { aiAdapters, now: () => stream.at });
    await call('security_monitor_settings_update', { ai: target });
    const learned = program(21, { agent: AGENT, exeExtra: { fingerprint: { unavailable: 'budget' } } });
    core.processor.processBatch(asItems([stream.snapshot([learned])]));
    core.processor.agents.update(AGENT, { learningUntil: 0 });
    core.processor.processBatch(asItems([stream.started(program(22, { agent: AGENT, fingerprint: 'a'.repeat(64) }))]));
    await core.aiIdle();
    assert.equal(core.store.listFindings({ rule: 'program-unverifiable' })[0].facts.reason, 'known-path-unavailable-now-fingerprinted');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /program-unverifiable/);

    const worker = { available: true, ruleSetVersion: 'test-version' };
    const first = await call('scanner_next', worker, internal);
    await call('scanner_report', { jobId: first.job.jobId, outcome: 'scan_failed' }, internal);
    const script = { status: 'found', location: 'private-home', path: '/root/private.sh', fingerprint: { sha256: 'b'.repeat(64), bytes: 42 } };
    core.scans.request({ program: program(23, { agent: AGENT, script }), agent: AGENT, which: 'script', state: { mode: 'strict' } });
    const { job } = await call('scanner_next', worker, internal);
    await call('scanner_report', { jobId: job.jobId, outcome: 'fetch_failed', fetch: { kind: 'refused', outcome: 'restricted_location' } }, internal);
    await core.aiIdle();
    assert.equal(core.store.listFindings({ rule: 'scan-private-location' })[0].ai, null);
    assert.equal(prompts.length, 1);
});
