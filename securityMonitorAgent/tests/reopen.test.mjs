// Integration step, Phase 3 items 4, 5 and 12: what the processor attaches to a finding for the AI input, when a recurring
// health or security finding opens again, and what the store guarantees to the notifier and to the AI (raise only, a
// budget that counts, a state that survives a restart).
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { HEALTH_RULES, STOP_GRACE_MS, createProcessor, foreignPolicyEvent } from '../lib/processor.mjs';
import { MS_DAY } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { createFakes } from './fakeModules.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const SELF = 'AchillesIDE/securityMonitorAgent';
const OTHER = 'Other/agent';

async function setup(t, { limits, file: given } = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const fakes = createFakes();
    const file = given || path.join(directory, 'm.sqlite');
    const store = openStore({ path: file, now: clock.now, ...(limits ? { limits } : {}) });
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const announced = [];
    const make = (target = store) => createProcessor({ store: target, rules: fakes.rules, baseline: fakes.baseline, self: SELF, now: clock.now, limits, onFindings: (events) => announced.push(events) });
    return { store, processor: make(), make, fakes, stream: createStream({ at: clock.now() }), clock, announced, file };
}

const feed = (processor, records) => processor.processBatch(asItems(records));
const findingsOf = (store, rule) => store.listFindings({ rule });

test('a finding carries what the AI input reads: parents by ppid, the CPU seconds of the last usage, and every rule that matched the program', async (t) => {
    const { store, processor, fakes, stream } = await setup(t);
    processor.agents.ensure('AchillesIDE/explorer', stream.at);
    processor.agents.update('AchillesIDE/explorer', { firstSeen: 1, learningUntil: 0 });
    const shell = program(5, { name: 'sh', exe: '/usr/bin/sh', fingerprint: 's'.repeat(64) });
    const middle = { ...program(6, { name: 'python3', exe: '/usr/bin/python3', fingerprint: 'p'.repeat(64) }), ppid: 5 };
    const child = { ...program(7, { name: 'dropper', exe: '/tmp/dropper' }), ppid: 6 };
    fakes.hitsFor.set('dropper', [
        { rule: 'R2', severity: 'high', title: 'tmp', facts: { which: 'exe' } },
        { rule: 'R4', severity: 'medium', title: 'download and run', facts: {} },
    ]);
    feed(processor, [stream.snapshot([shell, middle])]);
    // The program waits for its fingerprint; a usage record arrives first, then the fingerprint settles it.
    feed(processor, [stream.started(child), stream.usage([[child.pid, child.start, child.gen, 12.5, 1000]])]);
    feed(processor, [stream.fingerprint(child, 'exe', 'd'.repeat(64))]);
    const r2 = findingsOf(store, 'R2')[0];
    assert.deepEqual(r2.context.parents, ['python3', 'sh'], 'nearest first');
    assert.equal(r2.context.cpuSeconds, 12.5);
    // The matched rules are those of the program, the entry finding of the baseline included, and every finding has them.
    assert.deepEqual(r2.context.matchedRules.map((hit) => [hit.rule, hit.severity]), [['R2', 'high'], ['R4', 'medium'], ['new-program', 'medium']]);
    assert.deepEqual(findingsOf(store, 'new-program')[0].context.matchedRules, r2.context.matchedRules);
    assert.equal(r2.program.signals.pipeToShell, false, 'the signals the AI input reads are kept with the program');
});

test('only a new finding or a raised severity is announced, and only after the batch is committed; a rolled-back batch announces nothing', async (t) => {
    const { store, processor, fakes, stream, announced } = await setup(t);
    fakes.hitsFor.set('bad', [{ rule: 'R3', severity: 'medium', title: 'name', facts: {} }]);
    const first = program(10, { name: 'bad', fingerprint: 'a'.repeat(64) });
    const records = [stream.started(first)];
    // A batch the database refuses.
    const original = store.setCursor;
    store.setCursor = () => { throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' }); };
    assert.throws(() => feed(processor, records), /disk I\/O error/);
    store.setCursor = original;
    assert.deepEqual(announced, [], 'nothing of a failed batch is announced');
    feed(processor, records);
    assert.equal(announced.length, 1);
    assert.deepEqual(announced[0].map((event) => [event.rule, event.created, event.raised]), [['R3', true, false]]);
    // The same program again: a count-only repeat is not announced (the A14 control repeats thousands of them).
    feed(processor, [stream.started({ ...program(11, { name: 'bad', fingerprint: 'a'.repeat(64) }) })]);
    assert.equal(findingsOf(store, 'R3')[0].count, 2);
    assert.equal(announced.length, 1);
    // A repeat with a higher severity is announced as raised.
    fakes.hitsFor.set('bad', [{ rule: 'R3', severity: 'high', title: 'name', facts: {} }]);
    feed(processor, [stream.started({ ...program(12, { name: 'bad', fingerprint: 'a'.repeat(64) }) })]);
    assert.deepEqual(announced[1].map((event) => [event.created, event.raised]), [[false, true]]);
    assert.equal(findingsOf(store, 'R3')[0].severity, 'high');
});

test('a foreign grant holder reopens a dismissed finding only when the set of foreign holders is another one; a repeated hello changes nothing but the count', async (t) => {
    const { store, processor, stream, make, file } = await setup(t);
    const hello = (holders) => stream.hello({ holders });
    feed(processor, [hello([SELF, OTHER])]);
    const finding = findingsOf(store, HEALTH_RULES.foreignHolder)[0];
    store.setFindingStatus(finding.id, 'dismissed');
    feed(processor, [hello([SELF, OTHER]), hello([SELF, OTHER])]);
    let again = store.getFinding(finding.id);
    assert.deepEqual([again.status, again.count], ['dismissed', 3], 'the same set again: stays dismissed, the count goes up');
    // A core restart (a new processor on the same database) says the same set once more: still no new occurrence.
    const restarted = make();
    feed(restarted, [hello([SELF, OTHER])]);
    assert.equal(store.getFinding(finding.id).status, 'dismissed');
    // Another set: the holder's finding is open again, and the third agent has its own.
    feed(restarted, [hello([SELF, OTHER, 'Third/agent'])]);
    again = store.getFinding(finding.id);
    assert.deepEqual([again.status, again.count, again.lastAt >= finding.lastAt], ['open', 5, true]);
    assert.equal(findingsOf(store, HEALTH_RULES.foreignHolder).length, 2);
    assert.deepEqual(again.facts.holders, [OTHER, 'Third/agent'], 'the facts show the set of the new occurrence');
    void file;
});

test('a switch list that is not the monitor\'s own reopens its finding for a new revision, not for the same one', async (t) => {
    const { store, processor, stream } = await setup(t);
    const echo = (revision) => stream.hello({ policy: { revision, off: ['AchillesIDE/explorer'], scanPrivateHome: [] } });
    feed(processor, [echo(500)]);
    const finding = findingsOf(store, HEALTH_RULES.foreignPolicy)[0];
    assert.equal(finding.dedupeKey, 'foreign');
    store.setFindingStatus(finding.id, 'dismissed');
    feed(processor, [echo(500), echo(500)]);
    // Coordinator decision (review fix batch 1, I2): one count per distinct foreign revision; repeated hellos of the same
    // list (every reconnection says it again) add nothing. This assertion said 3 before.
    assert.deepEqual([store.getFinding(finding.id).status, store.getFinding(finding.id).count], ['dismissed', 1]);
    // The stream client reports the same list through its stale-revision answer: the same occurrence, from the other site.
    store.upsertFinding({ agent: 'unknown', rule: HEALTH_RULES.foreignPolicy, key: 'foreign', severity: 'high', title: 'T', facts: { revision: 500 }, event: foreignPolicyEvent(500), reopen: true, once: true, at: stream.at });
    assert.equal(store.getFinding(finding.id).status, 'dismissed', 'both sites name revision 500 the same way');
    feed(processor, [echo(501)]);
    const reopened = store.getFinding(finding.id);
    assert.deepEqual([reopened.status, reopened.facts.revision, reopened.count], ['open', 501, 2], 'one count per distinct revision (was 5)');
});

test('a disabled agent that is seen running again opens its finding again for a new stop and reappearance, and not otherwise', async (t) => {
    const { store, processor, stream } = await setup(t);
    assert.equal(HEALTH_RULES.runningAgain, 'disabled-agent-running', 'the id the notifier sends at once');
    const agent = 'AchillesIDE/explorer';
    feed(processor, [stream.snapshot([program(10, { name: 'tool', fingerprint: 'a'.repeat(64) })])]);
    const { id } = store.upsertFinding({ agent, rule: 'R2', key: 'k', severity: 'high', title: 'T', at: stream.at });
    const stop = (outcomeAt) => { store.setFindingStop(id, { requestedAt: outcomeAt, requestedBy: 'ana', outcome: 'disabled', outcomeAt }); processor.refreshStops(); };
    stop(stream.at);
    feed(processor, [stream.advance(STOP_GRACE_MS).started(program(11, { name: 'back', fingerprint: 'b'.repeat(64) }))]);
    const finding = findingsOf(store, HEALTH_RULES.runningAgain)[0];
    assert.deepEqual([finding.status, finding.severity, finding.count], ['open', 'high', 1]);
    store.setFindingStatus(finding.id, 'dismissed');
    // Nothing new has been stopped: more programs of the agent change nothing.
    feed(processor, [stream.advance(1000).started(program(12, { name: 'more', fingerprint: 'c'.repeat(64) }))]);
    assert.deepEqual([store.getFinding(finding.id).status, store.getFinding(finding.id).count], ['dismissed', 1]);
    // The administrator stops it again, and it comes back again.
    stop(stream.at + 5000);
    feed(processor, [stream.advance(STOP_GRACE_MS + 5000).started(program(13, { name: 'again', fingerprint: 'd'.repeat(64) }))]);
    const second = store.getFinding(finding.id);
    assert.deepEqual([second.status, second.count], ['open', 2]);
});

test('storage: a new crossing reopens the finding, a restart that finds the storage still full is not a new crossing', async (t) => {
    const limits = { databaseBytes: 2 * 1024 * 1024, reserveBytes: 512 * 1024, maxKnownProgramsPerAgent: 5000 };
    const { store, processor, stream, file, clock, make } = await setup(t, { limits });
    const fill = () => store.transaction(() => { for (let index = 0; index < 500; index += 1) store.upsertFinding({ agent: 'a/b', rule: 'R1', key: `k${index}`, severity: 'low', title: 'T', facts: { filler: 'x'.repeat(4000) }, at: 1 }); });
    fill();
    assert.equal(processor.maintain(stream.at).storage.transition, 'nearly-full');
    const finding = findingsOf(store, HEALTH_RULES.storage)[0];
    store.setFindingStatus(finding.id, 'dismissed');
    // A restart while it is still full: a new store and processor on the same file.
    store.close();
    const again = openStore({ path: file, now: clock.now, limits });
    t.after(() => { try { again.close(); } catch { /* closed */ } });
    assert.equal(again.storageState, 'nearly-full', 'the state is kept');
    const restarted = make(again);
    const second = restarted.maintain(stream.at + 1000);
    assert.equal(second.storage.transition, null);
    assert.deepEqual([again.getFinding(finding.id).status, again.getFinding(finding.id).count], ['dismissed', 1]);
    // Space is freed, then the limit is crossed again: a new occurrence.
    again.db.exec("DELETE FROM findings WHERE rule = 'R1'");
    again.reclaim();
    assert.equal(restarted.maintain(stream.at + 2000).storage.transition, 'ok');
    again.transaction(() => { for (let index = 0; index < 500; index += 1) again.upsertFinding({ agent: 'a/b', rule: 'R1', key: `k${index}`, severity: 'low', title: 'T', facts: { filler: 'x'.repeat(4000) }, at: 1 }); });
    assert.equal(restarted.maintain(stream.at + 3000).storage.transition, 'nearly-full');
    assert.deepEqual([again.getFinding(finding.id).status, again.getFinding(finding.id).count], ['open', 2]);
});

test('a program rule that repeats with the same command and severity stays dismissed and only counts; `reopen` needs an event', async (t) => {
    const { store, processor, fakes, stream } = await setup(t);
    fakes.hitsFor.set('bad', [{ rule: 'R3', severity: 'high', title: 'name', facts: {} }]);
    feed(processor, [stream.started(program(10, { name: 'bad', fingerprint: 'a'.repeat(64) }))]);
    const finding = findingsOf(store, 'R3')[0];
    store.setFindingStatus(finding.id, 'dismissed');
    feed(processor, [stream.started(program(11, { name: 'bad', fingerprint: 'a'.repeat(64) }))]);
    assert.deepEqual([store.getFinding(finding.id).status, store.getFinding(finding.id).count], ['dismissed', 2]);
    // `reopen` without an event does nothing either.
    store.upsertFinding({ agent: finding.agent, rule: 'R3', key: finding.dedupeKey, severity: 'high', title: 'name', reopen: true, at: stream.at });
    assert.equal(store.getFinding(finding.id).status, 'dismissed');
});

test('store: the AI never lowers a severity and tolerates a deleted row; the notifier\'s queries come oldest first', async (t) => {
    const { store } = await setup(t);
    const high = store.upsertFinding({ agent: 'a/b', rule: 'R3', key: 'k', severity: 'high', title: 'T', at: 100 });
    assert.equal(store.raiseFindingSeverity(high.id, 'low'), true);
    assert.equal(store.getFinding(high.id).severity, 'high', 'a slow writer that read "medium" cannot lower it');
    const medium = store.upsertFinding({ agent: 'a/b', rule: 'R4', key: 'k', severity: 'medium', title: 'T', at: 50 });
    // N3: a raise makes the finding news again from the time of the raise (given here, so the order below is fixed).
    store.raiseFindingSeverity(medium.id, 'high', 60);
    assert.equal(store.getFinding(medium.id).severity, 'high');
    assert.equal(store.getFinding(medium.id).notifyAt, 60);
    assert.equal(store.raiseFindingSeverity('999999', 'high'), false, 'a row that is gone');
    assert.deepEqual(store.findingsFirstSeenSince(0).map((finding) => finding.firstAt), [50, 100], 'oldest first, whatever the severity');
    assert.deepEqual(store.findingsFirstSeenSince(100).map((finding) => finding.id), [high.id], 'the start time is inclusive');
    store.setFindingStatus(medium.id, 'acknowledged');
    assert.deepEqual(store.openHighFindings().map((finding) => finding.id), [high.id]);
});

test('the daily model budget counts in the database, admits nothing at zero, and keeps only the last days', async (t) => {
    const { store, clock } = await setup(t);
    assert.equal(store.tryReserveAiCall('2026-12-11', 0), false, 'a budget of zero admits nothing, also on a day with no row yet');
    assert.equal(store.aiCallsOn('2026-12-11'), 0);
    assert.deepEqual([1, 2, 3].map(() => store.tryReserveAiCall('2026-12-11', 2)), [true, true, false]);
    assert.equal(store.tryReserveAiCall('2026-12-12', 2), true, 'a new day starts again');
    assert.equal(store.tryReserveAiCall('2026-12-11', 1), false, 'a lowered limit applies to the calls already made');
    assert.equal(store.aiCallsOn('2026-12-11'), 2);
    store.db.exec("INSERT INTO ai_budget (day, calls) VALUES ('2026-01-01', 5)");
    store.retain({ recordsDays: 30, countersDays: 30, gapsDays: 403, findingsDays: 403, auditDays: 403, evidenceDays: 90 }, Date.parse('2026-12-12T00:00:00Z'));
    assert.deepEqual(store.db.prepare('SELECT day FROM ai_budget ORDER BY day').all().map((row) => row.day), ['2026-12-11', '2026-12-12']);
    assert.ok(clock.now() > 0 && MS_DAY > 0);
});

test('a finding is news again from the time it is reopened by a new event or raised, and not for a count-only repeat', async (t) => {
    const { store } = await setup(t);
    const first = store.upsertFinding({ agent: 'a/b', rule: 'foreign-policy', key: 'foreign', severity: 'medium', title: 'T', event: 'e1', reopen: true, at: 100 });
    assert.deepEqual([store.getFinding(first.id).event, store.getFinding(first.id).notifyAt], ['e1', null]);
    store.upsertFinding({ agent: 'a/b', rule: 'foreign-policy', key: 'foreign', severity: 'medium', title: 'T', event: 'e1', reopen: true, at: 200 });
    assert.equal(store.getFinding(first.id).notifyAt, null, 'the same event again is not news');
    store.upsertFinding({ agent: 'a/b', rule: 'foreign-policy', key: 'foreign', severity: 'medium', title: 'T', event: 'e2', reopen: true, at: 300 });
    assert.equal(store.getFinding(first.id).notifyAt, 300);
    assert.deepEqual(store.findingsFirstSeenSince(250).map((finding) => finding.id), [first.id], 'listed by the later time');
    assert.deepEqual(store.findingsFirstSeenSince(301), []);
    const rule = store.upsertFinding({ agent: 'a/b', rule: 'R4', key: 'k', severity: 'medium', title: 'T', at: 400 });
    store.upsertFinding({ agent: 'a/b', rule: 'R4', key: 'k', severity: 'medium', title: 'T', at: 500 });
    assert.equal(store.getFinding(rule.id).notifyAt, null);
    store.upsertFinding({ agent: 'a/b', rule: 'R4', key: 'k', severity: 'high', title: 'T', at: 600 });
    assert.equal(store.getFinding(rule.id).notifyAt, 600, 'a raise is news');
});
