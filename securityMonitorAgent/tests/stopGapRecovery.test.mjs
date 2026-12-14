// A9 follow-up: a gap leaves the monitor's view stale until the next complete snapshot, and the evidence of the gap
// belongs to the stop request that was pending when it happened (kept on its record, so a rebuild or restart keeps it).
import assert from 'node:assert/strict';
import test from 'node:test';

import * as baseline from '../lib/baseline.mjs';
import * as rules from '../lib/rules.mjs';
import { STOP_GRACE_MS } from '../lib/processor.mjs';
import { startCore } from '../server/core.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';
import { actorForIpc } from '../lib/admin.mjs';
import { grant, sharedInvocationAuth } from './helpers.mjs';
import { pathToFileURL } from 'node:url';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const feed = (core, records) => core.processor.processBatch(asItems(records));

async function scenario(t, { gap = true, scope = 'all', late = null, lateWhen = 'after4' }) {
    const directory = await tempDir(t);
    const clock = createClock();
    const core = await startCore({ env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' }, now: clock.now, rules, baseline, startStream: false, timers: false });
    t.after(() => core.stop());
    const call = (op, args = {}) => core.dispatch({ op, args, actor: admin });
    const stream = createStream({ at: clock.now() });
    const move = (ms) => { clock.advance(ms); stream.set(clock.now()); };
    const agent = 'AchillesIDE/dpuAgent';
    const p1 = program(71, { agent, fingerprint: 'a'.repeat(64) });
    const p2 = program(72, { agent, fingerprint: 'a'.repeat(64) }); // same instance inst-1
    feed(core, [stream.firstHello(), stream.snapshot([p1])]);                                   // 1
    const id = core.store.upsertFinding({ agent, rule: 'R2', key: 'k', severity: 'high', title: 'T', owner: p1.owner, at: clock.now() }).id;
    const request = await call('security_monitor_finding_update', { id, action: 'stop_requested' }); // 2
    const out = { targetAbsent: request.finding.stop.targetAbsent ?? false };
    move(1000);
    if (gap) feed(core, [stream.gap({ reason: 'overrun', scope })]);                            // 3 (P2 starts unseen)
    else feed(core, [stream.started(p2)]);                                                     // control: P2 seen
    move(1000);
    feed(core, [stream.exited(p1)]);                                                           // 4
    const s4 = core.store.getFinding(id).stop;
    out.after4 = [s4.outcome, s4.observed ?? null];
    const answer = async () => {
        try { const r = await call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId: request.requestId, outcome: late }); return `applied=${r.applied}`; }
        catch (error) { return `error=${error.code}`; }
    };
    if (late && lateWhen === 'after4') out.late = await answer();
    move(1000);
    feed(core, [stream.snapshot([p2])]);                                                       // 5
    if (late && lateWhen === 'after5') out.late = await answer();
    const s5 = core.store.getFinding(id).stop;
    out.after5 = [s5.outcome, s5.observed ?? null, s5.resumedAt ? 'resumedAt' : 'noResume'];
    out.running = core.store.listFindings({ rule: 'disabled-agent-running' }).map((f) => `${f.rule}/${f.severity}`);
    // past grace: the next complete snapshot still listing I1
    move(STOP_GRACE_MS);
    feed(core, [stream.snapshot([p2])]);
    const s6 = core.store.getFinding(id).stop;
    out.afterGrace = [s6.outcome, s6.observed ?? null];
    out.running6 = core.store.listFindings({ rule: 'disabled-agent-running' }).length;
    out.observedAudits = core.store.listAudit({ action: 'finding.stop_observed' }).map((a) => `${a.detail.outcome}/${a.detail.observed}`);
    return out;
}


const AGENT = 'AchillesIDE/dpuAgent';

async function open(t) {
    const directory = await tempDir(t);
    const clock = createClock();
    const core = await startCore({ env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' }, now: clock.now, rules, baseline, startStream: false, timers: false });
    t.after(() => core.stop());
    const call = (op, args = {}) => core.dispatch({ op, args, actor: admin });
    const stream = createStream({ at: clock.now() });
    const move = (ms) => { clock.advance(ms); stream.set(clock.now()); };
    const p1 = program(71, { agent: AGENT, fingerprint: 'a'.repeat(64) });
    const p2 = program(72, { agent: AGENT, fingerprint: 'a'.repeat(64) });
    feed(core, [stream.firstHello(), stream.snapshot([p1])]);
    const id = core.store.upsertFinding({ agent: AGENT, rule: 'R2', key: 'k', severity: 'high', title: 'T', owner: p1.owner, at: clock.now() }).id;
    const stop = () => core.store.getFinding(id).stop;
    const request = () => call('security_monitor_finding_update', { id, action: 'stop_requested' });
    const answer = (requestId, outcome) => call('security_monitor_finding_update', { id, action: 'stop_outcome', requestId, outcome });
    const running = () => core.store.listFindings({ rule: 'disabled-agent-running' });
    return { core, call, clock, stream, move, p1, p2, id, stop, request, answer, running };
}

test('control, no gap: P2 in the table, no premature settlement, no false High', async (t) => {
    const r = await scenario(t, { gap: false });
    assert.equal(r.targetAbsent, false);
    assert.deepEqual(r.after4, [null, null]);
    assert.deepEqual(r.running, []);
});

for (const scope of ['all', AGENT]) {
    test(`D1: after a gap (scope ${scope}) the exit of the last known program settles nothing, and the recovery snapshot raises nothing`, async (t) => {
        const r = await scenario(t, { gap: true, scope });
        assert.deepEqual(r.after4, [null, null], 'settled at the exit');
        assert.deepEqual(r.after5, [null, null, 'noResume']);
        assert.deepEqual(r.running, [], 'false High disabled-agent-running');
        assert.deepEqual(r.afterGrace, ['not_disabled', 'same-instance'], 'the same instance, still running past grace');
        assert.equal(r.running6, 0);
        assert.deepEqual(r.observedAudits, ['not_disabled/same-instance']);
    });
}

for (const late of ['refused', 'no_answer', 'disabled']) {
    for (const lateWhen of ['after4', 'after5']) {
        test(`D1: a late ${late} answer ${lateWhen} the gap is applied`, async (t) => {
            const r = await scenario(t, { gap: true, late, lateWhen });
            assert.equal(r.late, 'applied=true');
        });
    }
}

test('D1: a real disable after the gap, then a new instance, opens running-again', async (t) => {
    const w = await open(t);
    const request = await w.request();
    w.move(1000); feed(w.core, [w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    w.move(1000); feed(w.core, [w.stream.exited(w.p1)]);
    w.move(1000); feed(w.core, [w.stream.snapshot([w.p2])]);
    assert.equal((await w.answer(request.requestId, 'disabled')).applied, true);
    w.move(5000); feed(w.core, [w.stream.exited(w.p2), w.stream.snapshot([])]);
    w.move(STOP_GRACE_MS * 2);
    feed(w.core, [w.stream.started(program(90, { agent: AGENT, fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-9' } }))]);
    assert.equal(w.running().filter((f) => f.status === 'open').length, 1);
});

test('guard: gap, then an empty complete snapshot settles disabled/no-programs, and a later instance is a reappearance', async (t) => {
    const w = await open(t);
    await w.request();
    w.move(1000); feed(w.core, [w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    w.move(1000); feed(w.core, [w.stream.exited(w.p1)]);
    w.move(1000); feed(w.core, [w.stream.snapshot([])]);
    assert.deepEqual([w.stop().outcome, w.stop().observed], ['disabled', 'no-programs']);
    w.move(1000); feed(w.core, [w.stream.started(program(90, { agent: AGENT, fingerprint: 'a'.repeat(64), ownerExtra: { instance: 'inst-9' } }))]);
    assert.equal(w.running().length, 1);
});

test('guard: gap, a recovery snapshot listing I1, then the exit of its last program settles disabled/no-programs', async (t) => {
    const w = await open(t);
    await w.request();
    w.move(1000); feed(w.core, [w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    w.move(1000); feed(w.core, [w.stream.snapshot([w.p1])]);
    assert.equal(w.stop().outcome, null);
    w.move(1000); feed(w.core, [w.stream.exited(w.p1)]);
    assert.deepEqual([w.stop().outcome, w.stop().observed], ['disabled', 'no-programs']);
});

test('D2: a superseding request on the same finding inherits no gap evidence', async (t) => {
    const w = await open(t);
    const first = await w.request();
    w.move(1000); feed(w.core, [w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    assert.ok(w.stop().gapAt > 0, 'the gap is kept on the request that was pending');
    w.move(1000); feed(w.core, [w.stream.snapshot([w.p1])]);
    const second = await w.request();
    assert.notEqual(first.requestId, second.requestId);
    assert.equal(w.stop().gapAt, undefined, 'the new record has no marker');
    w.move(61000); feed(w.core, [w.stream.snapshot([w.p1])]);
    w.move(61000); feed(w.core, [w.stream.snapshot([w.p1])]);
    assert.equal(w.stop().outcome, null, 'no gap since this request: a same-instance snapshot decides nothing');
    assert.equal(w.core.store.listAudit({ action: 'finding.stop_observed' }).length, 0);
});

test('D2: a restart after the gap still reaches not_disabled', async (t) => {
    const w = await open(t);
    await w.request();
    w.move(1000); feed(w.core, [w.stream.gap({ reason: 'overrun', scope: 'all' })]);
    w.core.processor.reloadState();
    w.move(1000); feed(w.core, [w.stream.snapshot([w.p1])]);
    w.move(STOP_GRACE_MS + 1000); feed(w.core, [w.stream.snapshot([w.p1])]);
    assert.deepEqual([w.stop().outcome, w.stop().observed], ['not_disabled', 'same-instance']);
});

for (const variant of ['control', 'second-agent', 'delayed-no-answer']) {
    test(`D2 (supplied repro): ${variant} settles not_disabled/same-instance after a gap`, async (t) => {
        const { core, call, clock, stream } = await open(t);
        const first = program(81, { agent: AGENT, fingerprint: 'a'.repeat(64) });
        const other = program(82, { agent: 'AchillesIDE/gitAgent', fingerprint: 'b'.repeat(64) });
        const step = (ms) => { clock.advance(ms); stream.set(clock.now()); };
        const both = () => feed(core, [stream.snapshot([first, other])]);
        both();
        const request = async (prog) => {
            const id = core.store.upsertFinding({ agent: prog.owner.agent, rule: 'R2', key: `repro${prog.pid}`, severity: 'high', title: 'T', owner: prog.owner, at: clock.now() }).id;
            const { requestId } = await call('security_monitor_finding_update', { id, action: 'stop_requested' });
            return { id, requestId };
        };
        const req = await request(first);
        const noAnswer = () => call('security_monitor_finding_update', { ...req, action: 'stop_outcome', outcome: 'no_answer' });
        if (variant !== 'delayed-no-answer') await noAnswer();
        step(5000);
        feed(core, [stream.gap({ reason: 'overrun', scope: 'all' })]);
        both();
        step(1000);
        if (variant === 'second-agent') await request(other);
        if (variant === 'delayed-no-answer') await noAnswer();
        step(61000); both();
        step(61000); both();
        const stop = core.store.getFinding(req.id).stop;
        assert.deepEqual([stop.outcome, stop.observed], ['not_disabled', 'same-instance']);
    });
}
