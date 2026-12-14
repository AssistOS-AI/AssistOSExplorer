import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { HEALTH_RULES, STOP_GRACE_MS, createProcessor } from '../lib/processor.mjs';
import { MS_DAY, MS_HOUR } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { createFakes } from './fakeModules.mjs';
import { createClock, tempDir } from './helpers.mjs';
import { asItems, createStream, owner, program } from './streamRecords.mjs';

const SELF = 'AchillesIDE/securityMonitorAgent';

async function setup(t, { limits, processorOptions = {} } = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const fakes = createFakes();
    const file = path.join(directory, 'm.sqlite');
    const store = openStore({ path: file, now: clock.now, ...(limits ? { limits } : {}) });
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const echoes = [];
    const processor = createProcessor({ store, rules: fakes.rules, baseline: fakes.baseline, self: SELF, now: clock.now, limits, onPolicyEcho: (echo) => echoes.push(echo), ...processorOptions });
    const stream = createStream({ at: clock.now() });
    return { store, processor, fakes, stream, clock, echoes, file };
}

const feed = (processor, records, options) => processor.processBatch(asItems(records, options));

test('a program is judged when its fingerprint arrives: rules first, then the normal list; the key is made from the fingerprint', async (t) => {
    const { store, processor, fakes, stream } = await setup(t);
    const prog = program(10, { name: 'evil', exe: '/tmp/evil' });
    fakes.hitsFor.set('evil', [{ rule: 'R2', severity: 'high', title: 'tmp', facts: { which: 'exe' } }]);
    feed(processor, [stream.started(prog)]);
    assert.equal(store.countFindings(), 0, 'nothing is decided while the fingerprint is awaited');
    assert.equal(processor.status().pending, 1);
    feed(processor, [stream.fingerprint(prog, 'exe', 'a'.repeat(64))]);
    const finding = store.listFindings()[0];
    assert.equal(finding.rule, 'R2');
    assert.equal(finding.agent, 'AchillesIDE/explorer');
    assert.equal(finding.dedupeKey, `AchillesIDE/explorer|${'a'.repeat(64)}|none`);
    assert.equal(finding.program.exe.fingerprint.sha256, 'a'.repeat(64));
    assert.equal(finding.owner.container, 'ploinky_AchillesIDE_explorer');
    assert.deepEqual(fakes.calls.map((call) => call[0]).filter((kind) => ['record', 'fingerprint', 'decide'].includes(kind)), ['record', 'fingerprint', 'decide'], 'rules, then the fingerprint rules, then the list');
    assert.equal(processor.status().pending, 0);
});

test('the fingerprint rules run before the program is added to the normal list, so a known name is compared with what was known before', async (t) => {
    const { store, processor, fakes, stream } = await setup(t);
    const first = program(10, { name: 'tool', exe: '/usr/bin/tool' });
    feed(processor, [stream.started(first), stream.fingerprint(first, 'exe', '1'.repeat(64))]);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1);
    fakes.calls.length = 0;
    const second = program(11, { name: 'tool', exe: '/usr/bin/tool' });
    feed(processor, [stream.started(second), stream.fingerprint(second, 'exe', '2'.repeat(64))]);
    const entry = fakes.calls.find((call) => call[0] === 'fingerprint');
    assert.equal(entry[4], 1, 'the first tool was on the list when the second was checked');
});

test('a program whose fingerprint never arrives is judged after the settle time, with the path in its key', async (t) => {
    const { store, processor, stream, clock } = await setup(t, { processorOptions: { settleMs: 3000 } });
    const prog = program(10, { name: 'slow', exe: '/opt/slow' });
    feed(processor, [stream.started(prog)]);
    assert.equal(processor.tick(clock.now() + 2000), 0);
    assert.equal(processor.tick(stream.at + 3000), 1);
    assert.equal(processor.status().pending, 0);
    assert.equal(store.loadKnown()[0].key, 'AchillesIDE/explorer|/opt/slow|none');
    // A fingerprint that arrives later is applied to the rules only.
    feed(processor, [stream.fingerprint(prog, 'exe', 'b'.repeat(64))]);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1);
});

test('a script that is to be fingerprinted is waited for as well; an unavailable answer settles it', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'node', exe: '/usr/bin/node', script: { status: 'found', path: '/code/a.js', location: 'code', dirWorldWritable: false } });
    feed(processor, [stream.started(prog), stream.fingerprint(prog, 'exe', 'c'.repeat(64))]);
    assert.equal(processor.status().pending, 1, 'the script fingerprint is still awaited');
    feed(processor, [stream.unavailable(prog, 'script', 'restricted')]);
    assert.equal(processor.status().pending, 0);
    assert.equal(store.loadKnown()[0].scriptSha256, null);
});

test('a snapshot lists a program that never had a started record: it is new; a repeat of the snapshot adds nothing', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'tool', fingerprint: 'd'.repeat(64) });
    feed(processor, [stream.snapshot([prog])]);
    const totals = () => store.counterTotals().starts;
    assert.equal(totals(), 1);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1);
    for (let index = 0; index < 5; index += 1) feed(processor, [stream.advance(60_000).snapshot([prog])]);
    assert.equal(totals(), 1, 'the same program in later snapshots is not a new start');
});

test('an exit before the fingerprint is counted when the program settles; start and exit pairs fill the hourly counters', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'sleep', exe: '/usr/bin/sleep' });
    feed(processor, [stream.started(prog), stream.exited(prog)]);
    assert.equal(store.counterTotals().exits, 0);
    feed(processor, [stream.fingerprint(prog, 'exe', 'e'.repeat(64))]);
    assert.deepEqual({ ...store.counterTotals() }, { starts: 1, exits: 1 });
    assert.equal(store.countEvents(), 0, 'a known program leaves no start and exit rows');
    const rows = store.listCounters({ agent: 'AchillesIDE/explorer', from: 0, to: stream.at + MS_HOUR });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hour, Math.floor(stream.at / MS_HOUR), 'the hour is the one of the record, not of the clock');
});

test('a program outside the normal list leaves start and exit rows and a finding; a relaxed agent only the rows', async (t) => {
    const { store, processor, stream, clock } = await setup(t);
    feed(processor, [stream.snapshot([program(1, { name: 'seed', fingerprint: '0'.repeat(64) }), program(2, { agent: 'AchillesIDE/roboWorkAgent', name: 'seed', fingerprint: '0'.repeat(64) })])]);
    // After the learning window.
    stream.set(clock.now() + 2 * MS_DAY);
    const strict = program(20, { name: 'newcomer', exe: '/opt/new', fingerprint: '1'.repeat(64) });
    const relaxed = program(21, { agent: 'AchillesIDE/roboWorkAgent', name: 'tool', exe: '/opt/tool', fingerprint: '2'.repeat(64) });
    feed(processor, [stream.snapshot([strict, relaxed]), stream.advance(1000).exited(strict), stream.exited(relaxed)]);
    const findings = store.listFindings();
    assert.deepEqual(findings.map((finding) => [finding.agent, finding.rule, finding.severity]), [['AchillesIDE/explorer', 'new-program', 'medium']]);
    assert.deepEqual(store.listEvents({}).map((row) => [row.agent, row.kind]).sort(), [
        ['AchillesIDE/explorer', 'exit'], ['AchillesIDE/explorer', 'start'], ['AchillesIDE/roboWorkAgent', 'exit'], ['AchillesIDE/roboWorkAgent', 'start'],
    ]);
});

test('a new agent learns for the learning window; learned programs become normal; the window is on the time of the records', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'tool', fingerprint: 'f'.repeat(64) });
    feed(processor, [stream.snapshot([prog])]);
    const agent = store.getAgent('AchillesIDE/explorer');
    assert.equal(agent.learningUntil, stream.at + 24 * MS_HOUR);
    assert.equal(agent.learningReason, 'new-agent');
    assert.equal(agent.firstSeen, stream.at);
    stream.advance(23 * MS_HOUR);
    feed(processor, [stream.started(program(11, { name: 'other', fingerprint: '3'.repeat(64) }))]);
    assert.equal(store.countFindings(), 0, 'inside the window everything seen becomes normal');
    assert.equal(store.countKnown('AchillesIDE/explorer'), 2);
    stream.advance(2 * MS_HOUR);
    feed(processor, [stream.started(program(12, { name: 'third', fingerprint: '4'.repeat(64) }))]);
    assert.equal(store.countFindings(), 1, 'after it a never-seen program is a finding');
});

test('an administrator\'s Reinstall and an image id change open a learning window; a changed reference is only an entry', async (t) => {
    const { store, processor, stream, fakes } = await setup(t);
    const base = (extra = {}) => program(10, { name: 'tool', fingerprint: 'a'.repeat(64), ownerExtra: extra });
    feed(processor, [stream.snapshot([base()])]);
    stream.advance(48 * MS_HOUR);
    feed(processor, [stream.started(program(11, { name: 'late', fingerprint: 'b'.repeat(64) }))]);
    assert.equal(store.countFindings(), 1, 'the learning of the first day is over');
    stream.advance(1000);
    feed(processor, [stream.started(program(12, { name: 'reinstalled', fingerprint: 'c'.repeat(64), ownerExtra: { lastReinstall: { at: stream.at - 500, actorKind: 'admin' } } }))]);
    const afterReinstall = store.getAgent('AchillesIDE/explorer');
    assert.equal(afterReinstall.learningUntil, stream.at + MS_HOUR);
    assert.equal(afterReinstall.learningReason, 'admin-reinstall');
    assert.equal(store.countFindings(), 1, 'the program that arrived with the Reinstall is learned');
    stream.advance(2 * MS_HOUR);
    feed(processor, [stream.started(program(13, { name: 'again', fingerprint: 'd'.repeat(64), ownerExtra: { lastReinstall: { at: stream.at - 500, actorKind: 'agent' } } }))]);
    assert.equal(store.countFindings(), 2, 'an agent\'s own Reinstall opens nothing');
    feed(processor, [stream.started(program(14, { name: 'img', fingerprint: 'e'.repeat(64), ownerExtra: { imageId: 'sha256:other-id', lastReinstall: { at: stream.at - 500, actorKind: 'agent' } } }))]);
    assert.equal(store.getAgent('AchillesIDE/explorer').learningReason, 'image-id-changed');
    feed(processor, [stream.started(program(15, { name: 'ref', fingerprint: 'f'.repeat(64), ownerExtra: { imageRef: 'image/other', imageId: 'sha256:other-id', lastReinstall: { at: stream.at - 500, actorKind: 'agent' } } }))]);
    const entry = store.listFindings({ rule: 'agent-image-changed' });
    assert.equal(entry.length, 1);
    assert.equal(entry[0].severity, 'medium');
    assert.ok(fakes.calls.some((call) => call[0] === 'trigger'));
});

test('A4: records for an agent that is switched off are dropped; nothing of it is stored; its live programs are forgotten', async (t) => {
    const { store, processor, stream } = await setup(t);
    const kept = program(10, { name: 'tool', fingerprint: 'a'.repeat(64) });
    const doomed = program(11, { agent: 'AchillesIDE/roboWorkAgent', name: 'tool', fingerprint: 'b'.repeat(64) });
    feed(processor, [stream.snapshot([kept, doomed])]);
    assert.equal(processor.status().live, 2);
    processor.agents.update('AchillesIDE/roboWorkAgent', { monitoring: false, monitoringChangedAt: stream.at, monitoringChangedBy: 'ana' });
    processor.agentSwitchedOff('AchillesIDE/roboWorkAgent');
    assert.equal(processor.status().live, 1);
    const before = { counters: { ...store.counterTotals() }, known: store.countKnown('AchillesIDE/roboWorkAgent'), findings: store.countFindings(), events: store.countEvents() };
    const planted = program(12, { agent: 'AchillesIDE/roboWorkAgent', name: 'evil', exe: '/tmp/evil', fingerprint: 'c'.repeat(64) });
    feed(processor, [stream.started(planted), stream.fingerprint(planted, 'exe', 'c'.repeat(64)), stream.usage([[12, 120, 1, 999, 1]]), stream.exited(planted), stream.exited(doomed),
        stream.snapshot([program(13, { agent: 'AchillesIDE/roboWorkAgent', name: 'x', fingerprint: 'd'.repeat(64) })])]);
    assert.deepEqual({ counters: { ...store.counterTotals() }, known: store.countKnown('AchillesIDE/roboWorkAgent'), findings: store.countFindings(), events: store.countEvents() }, before);
    assert.equal(processor.status().droppedOff, 2);
    assert.equal(store.listCounters({ agent: 'AchillesIDE/roboWorkAgent', from: 0, to: stream.at * 2 }).length, 1, 'only what was stored before the switch');
    // The other agent is unaffected, and the gap that the Router sends for the switch is stored.
    feed(processor, [stream.gap({ reason: 'monitoring-off', scope: 'AchillesIDE/roboWorkAgent', from: stream.at - 5000, to: stream.at })]);
    assert.equal(store.countGaps(), 1);
});

test('the markers of the Router\'s own normal state are not coverage gaps; real gaps and degraded notes are', async (t) => {
    const { store, processor, stream } = await setup(t);
    feed(processor, [
        stream.gap({ reason: 'monitoring-off', scope: 'pending', from: 5, to: 9 }),
        stream.gap({ reason: 'monitoring-off', scope: 'AchillesIDE/explorer', from: 7, to: 7 }),
        stream.gap({ reason: 'overrun', scope: 'all', from: 5, to: 9 }),
        stream.gap({ reason: 'degraded', scope: 'AchillesIDE/explorer', from: 9, to: 9, detail: 'command-line reader cannot start' }),
        stream.gap({ reason: 'router-restarted', scope: 'all', from: null, to: 11 }),
    ]);
    assert.deepEqual(store.listGaps({}).map((gap) => [gap.reason, gap.from, gap.detail]).reverse(), [['overrun', 5, null], ['degraded', 9, 'command-line reader cannot start'], ['router-restarted', null, null]]);
});

test('A29: a replay that overlaps what was committed changes nothing; the cursor survives a restart of the processor', async (t) => {
    const { store, processor, stream, fakes, clock } = await setup(t);
    const prog = program(10, { name: 'tool', exe: '/usr/bin/tool' });
    const records = [stream.started(prog), stream.fingerprint(prog, 'exe', 'a'.repeat(64)), stream.advance(1000).exited(prog), stream.gap({ reason: 'overrun', scope: 'all' })];
    feed(processor, [stream.firstHello(), ...records], { firstUnnumbered: true });
    const state = () => JSON.stringify({ totals: store.counterTotals(), gaps: store.countGaps(), findings: store.countFindings(), known: store.countKnown('AchillesIDE/explorer') });
    const once = state();
    assert.deepEqual(store.getCursor(), { epoch: stream.epoch, seq: records.at(-1).s });
    // The reconnect delivers the last three records again.
    feed(processor, records.slice(1));
    assert.equal(state(), once);
    assert.equal(processor.status().duplicates, 3);
    // A new processor on the same database starts from the stored cursor and drops the same overlap.
    const again = createProcessor({ store, rules: fakes.rules, baseline: fakes.baseline, self: SELF, now: clock.now });
    assert.deepEqual(again.cursor, { epoch: stream.epoch, seq: records.at(-1).s });
    again.processBatch(asItems(records));
    assert.equal(state(), once);
    assert.equal(again.status().duplicates, 4);
    // And the next record is taken.
    again.processBatch(asItems([stream.advance(1000).gap({ reason: 'overflow', scope: 'all' })]));
    assert.equal(store.countGaps(), 2);
});

test('A29: the gap that answers the cursor is not numbered, is stored, and moves the cursor; a new epoch starts a new sequence', async (t) => {
    const { store, processor, stream } = await setup(t);
    feed(processor, [stream.usage([]), stream.usage([]), stream.usage([])]);
    assert.equal(store.getCursor().seq, 3);
    // Reconnect to a Router that restarted: another epoch, a hello and the subscriber's own gap at the same position.
    const next = createStream({ epoch: 'f1f1f1f1f1f1f1f1', at: stream.at + 120_000 });
    const hello = { ...next.firstHello(), s: 40 };
    const personal = { t: 'gap', e: next.epoch, s: 40, at: next.at, from: null, to: next.at, reason: 'router-restarted', scope: 'all' };
    processor.processBatch([{ record: hello, unnumbered: true }, { record: personal, unnumbered: true }]);
    assert.equal(store.countGaps(), 1, 'the gap was stored');
    assert.deepEqual(store.getCursor(), { epoch: 'f1f1f1f1f1f1f1f1', seq: 40 }, 'the cursor moved to the position the gap answers');
    processor.processBatch(asItems([{ t: 'snapshot', e: next.epoch, s: 41, at: next.at, asOf: 40, part: 1, parts: 1, programs: [] }]));
    assert.equal(store.getCursor().seq, 41);
    // The hello alone never sets a cursor: an unsupported hello has none to give.
    processor.processBatch([{ record: { t: 'hello', e: null, s: 0, at: 5, supported: false, reason: 'not in a Box', holders: [], policy: null }, unnumbered: true }]);
    assert.equal(store.getCursor().seq, 41);
    assert.deepEqual(store.getMeta('deployment').supported, false);
    assert.equal(store.getMeta('deployment').reason, 'not in a Box');
});

test('holes in the sequence are normal and are not gaps', async (t) => {
    const { store, processor, stream } = await setup(t);
    const a = stream.usage([]);
    stream.rec('usage');
    stream.rec('usage');
    const b = stream.usage([]);
    feed(processor, [a, b]);
    assert.equal(store.countGaps(), 0);
    assert.equal(store.getCursor().seq, b.s);
});

test('A5: a holder of the grant other than the monitor raises one High finding, however often it is said', async (t) => {
    const { store, processor, stream } = await setup(t);
    const holders = [SELF, 'Other/agent', 'Another/holder'];
    feed(processor, [stream.firstHello({ holders }), stream.hello({ holders }), stream.hello({ holders })], { firstUnnumbered: true });
    const found = store.listFindings({ rule: HEALTH_RULES.foreignHolder });
    assert.deepEqual(found.map((finding) => [finding.agent, finding.severity]).sort(), [['Another/holder', 'high'], ['Other/agent', 'high']]);
    assert.equal(found.find((finding) => finding.agent === 'Other/agent').count, 3);
    // An empty list of holders is legitimate.
    const { store: other, processor: second, stream: s2 } = await setup(t);
    feed(second, [s2.firstHello({ holders: [] })], { firstUnnumbered: true });
    assert.equal(other.countFindings(), 0);
});

test('A5: the switch list in force is checked against the revisions the monitor sent, also in a replayed hello', async (t) => {
    const { store, processor, stream, echoes } = await setup(t);
    store.recordPolicySent({ revision: 1, off: ['a/b'], scanPrivateHome: [], at: 1 });
    store.recordPolicySent({ revision: 2, off: [], scanPrivateHome: ['a/b'], at: 2 });
    feed(processor, [stream.firstHello({ policy: { revision: 2, off: [], scanPrivateHome: ['a/b'] } })], { firstUnnumbered: true });
    feed(processor, [stream.hello({ policy: { revision: 1, off: ['a/b'], scanPrivateHome: [] } })]);
    assert.equal(store.countFindings(), 0, 'both are ours; an older one of ours replayed is not foreign');
    assert.deepEqual(echoes.map((echo) => echo.state), ['mine', 'mine']);
    feed(processor, [stream.hello({ policy: { revision: 3, off: ['x/y'], scanPrivateHome: [] } })]);
    feed(processor, [stream.hello({ policy: { revision: 2, off: ['x/y'], scanPrivateHome: [] } })]);
    feed(processor, [stream.hello({ policy: { revision: 9, off: [], scanPrivateHome: [] } })]);
    const foreign = store.listFindings({ rule: HEALTH_RULES.foreignPolicy });
    assert.equal(foreign.length, 1, 'one finding for the foreign list');
    assert.equal(foreign[0].severity, 'high');
    assert.equal(foreign[0].count, 3);
    assert.deepEqual(echoes.slice(2).map((echo) => echo.state), ['foreign', 'foreign', 'foreign']);
    feed(processor, [stream.hello({ policy: null })]);
    assert.equal(echoes.at(-1).state, 'missing', 'a Router without a list is told ours again');
    assert.equal(store.countFindings(), 1);
});

test('R6: a program outside the normal list that the CPU window calls busy raises one finding; known programs and switched-off rules do not', async (t) => {
    const { store, processor, stream, fakes, clock } = await setup(t);
    feed(processor, [stream.snapshot([program(1, { name: 'seed', fingerprint: '0'.repeat(64) })])]);
    stream.set(clock.now() + 2 * MS_DAY);
    const miner = program(30, { name: 'miner', exe: '/opt/miner', fingerprint: '5'.repeat(64) });
    const server = program(2, { name: 'seed', fingerprint: '0'.repeat(64) });
    const llm = program(31, { agent: 'local-llms/local-llm', name: 'runner', exe: '/opt/runner', fingerprint: '6'.repeat(64) });
    feed(processor, [stream.snapshot([miner, server, llm])]);
    processor.agents.update('local-llms/local-llm', { r6Enabled: false });
    for (const prog of [miner, server, llm]) fakes.busy.add(`${prog.pid}:${prog.start}`);
    for (let round = 0; round < 3; round += 1) {
        feed(processor, [stream.advance(10_000).usage([[30, 300, 1, 100 * round, 1], [2, 20, 1, 100 * round, 1], [31, 310, 1, 100 * round, 1], [99, 990, 1, 5, 1]])]);
    }
    const r6 = store.listFindings({ rule: 'R6' });
    assert.deepEqual(r6.map((finding) => [finding.agent, finding.count]), [['AchillesIDE/explorer', 1]]);
    assert.equal(r6[0].program.name, 'miner');
    assert.equal(fakes.calls.filter((call) => call[0] === 'cpu-add').every((call) => call[1] === 3), true, 'an id that is not live never reaches the window');
    feed(processor, [stream.exited(miner)]);
    assert.ok(fakes.forgotten.includes(`${miner.pid}:${miner.start}`));
});

test('a program that keeps rewriting its arguments is judged on the running count; the program of the record replaces the live one', async (t) => {
    const { store, processor, stream, fakes } = await setup(t);
    const prog = program(10, { name: 'rewriter', exe: '/opt/rw', fingerprint: '7'.repeat(64) });
    feed(processor, [stream.snapshot([prog])]);
    const changed = (count) => stream.advance(60_000).changed({ ...prog, cmd: { ...prog.cmd, text: `${prog.cmd.text} ${count}` } }, 'arguments', { count });
    feed(processor, [changed(4), changed(4)]);
    assert.equal(store.listFindings({ rule: 'arguments-rewritten' }).length, 0);
    feed(processor, [changed(4)]);
    const found = store.listFindings({ rule: 'arguments-rewritten' });
    assert.equal(found.length, 1);
    assert.equal(found[0].facts.count, 12);
    assert.deepEqual(fakes.calls.filter((call) => call[0] === 'changed').map((call) => call[2]), [4, 8, 12]);
});

test('a program replaced in place ends its old generation and is judged afresh', async (t) => {
    const { store, processor, stream, fakes } = await setup(t);
    const old = program(10, { name: 'sh', exe: '/usr/bin/sh', fingerprint: '8'.repeat(64) });
    feed(processor, [stream.snapshot([old])]);
    fakes.hitsFor.set('payload', [{ rule: 'R2', severity: 'high', title: 'tmp', facts: {} }]);
    const next = { ...program(10, { name: 'payload', exe: '/tmp/payload', gen: 2, fingerprint: '9'.repeat(64) }) };
    feed(processor, [stream.advance(1000).changed(next, 'executable')]);
    assert.equal(store.counterTotals().exits, 1, 'the old generation ended');
    assert.equal(store.counterTotals().starts, 2);
    assert.equal(store.listFindings({ rule: 'R2' }).length, 1);
    assert.equal(processor.status().live, 1);
});

test('a complete snapshot retires programs it does not list; an incomplete or scoped one retires only what it covers', async (t) => {
    const { processor, stream } = await setup(t);
    const a = program(10, { name: 'a', fingerprint: '1'.repeat(64) });
    const b = program(11, { name: 'b', fingerprint: '2'.repeat(64) });
    const c = program(12, { agent: 'AchillesIDE/roboWorkAgent', name: 'c', fingerprint: '3'.repeat(64) });
    feed(processor, [stream.snapshot([a, b, c])]);
    assert.equal(processor.status().live, 3);
    stream.advance(1000);
    feed(processor, [stream.snapshot([a], { part: 1, parts: 2 })]);
    assert.equal(processor.status().live, 3, 'parts of the snapshot are still to come');
    feed(processor, [stream.snapshot([], { part: 2, parts: 2, asOf: stream.seq - 1 })]);
    assert.equal(processor.status().live, 1, 'the snapshot is complete and lists only a: b and c are gone');
    feed(processor, [stream.snapshot([a, b, c])]);
    feed(processor, [stream.snapshot([a], { scope: 'AchillesIDE/explorer' })]);
    assert.equal(processor.status().live, 2, 'only the agent in scope lost b');
});

test('records about a program the monitor never saw are ignored and counted', async (t) => {
    const { store, processor, stream } = await setup(t);
    const ghost = program(77, { name: 'ghost' });
    feed(processor, [stream.exited(ghost), stream.fingerprint(ghost, 'exe', 'a'.repeat(64)), stream.usage([[77, 770, 1, 1, 1]])]);
    assert.equal(processor.status().orphans, 2);
    assert.equal(store.countFindings(), 0);
});

test('at most 5,000 known programs per agent: past the cap programs are counted by executable and one Medium finding says so', async (t) => {
    const { store, processor, stream } = await setup(t, { limits: { databaseBytes: 512 * 1024 * 1024, reserveBytes: 16 * 1024 * 1024, maxKnownProgramsPerAgent: 3 } });
    const progs = Array.from({ length: 6 }, (_, index) => program(10 + index, { name: 'tool', exe: '/opt/tool', script: { status: 'found', path: `/tmp/script-${index}.sh`, location: 'temp', dirWorldWritable: true, fingerprint: { sha256: String(index).repeat(64), bytes: 1 } }, fingerprint: 'a'.repeat(64) }));
    feed(processor, [stream.snapshot(progs)]);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 3);
    const cap = store.listFindings({ rule: HEALTH_RULES.tooManyPrograms });
    assert.equal(cap.length, 1);
    assert.equal(cap[0].severity, 'medium');
    const rows = store.listCounters({ agent: 'AchillesIDE/explorer', from: 0, to: stream.at * 2 });
    assert.equal(rows.length, 4, 'three programs of their own and one row for the rest, by executable');
    assert.equal(rows.reduce((sum, row) => sum + row.starts, 0), 6);
});

test('a disabled agent that is seen running again raises one High finding, but not while its container is still going down', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'tool', fingerprint: 'a'.repeat(64), exe: '/tmp/x' });
    feed(processor, [stream.snapshot([prog])]);
    const { id } = store.upsertFinding({ agent: 'AchillesIDE/explorer', rule: 'R2', key: 'k', severity: 'high', title: 'T', at: stream.at });
    store.setFindingStop(id, { requestedAt: stream.at, requestedBy: 'ana', outcome: 'disabled', outcomeAt: stream.at });
    processor.refreshStops();
    feed(processor, [stream.advance(10_000).started(program(11, { name: 'late', fingerprint: 'b'.repeat(64) }))]);
    assert.equal(store.listFindings({ rule: HEALTH_RULES.runningAgain }).length, 0);
    feed(processor, [stream.advance(STOP_GRACE_MS).started(program(12, { name: 'back', fingerprint: 'c'.repeat(64) }))]);
    const again = store.listFindings({ rule: HEALTH_RULES.runningAgain });
    assert.equal(again.length, 1);
    assert.deepEqual([again[0].severity, again[0].agent, again[0].facts.findingId], ['high', 'AchillesIDE/explorer', id]);
    assert.ok(store.getFinding(id).stop.resumedAt, 'the stop record shows that it was seen again');
    feed(processor, [stream.advance(1000).started(program(13, { name: 'more', fingerprint: 'd'.repeat(64) }))]);
    assert.equal(store.listFindings({ rule: HEALTH_RULES.runningAgain })[0].count, 1, 'said once');
});

test('storage: when only findings are left, one health finding and one coverage note are written, once', async (t) => {
    const limits = { databaseBytes: 2 * 1024 * 1024, reserveBytes: 512 * 1024, maxKnownProgramsPerAgent: 5000 };
    const { store, processor, stream } = await setup(t, { limits });
    store.transaction(() => {
        for (let index = 0; index < 500; index += 1) store.upsertFinding({ agent: 'a/b', rule: 'R1', key: `k${index}`, severity: 'low', title: 'T', facts: { filler: 'x'.repeat(4000) }, at: 1 });
    });
    const first = processor.maintain(stream.at);
    assert.equal(first.storage.state, 'nearly-full');
    processor.maintain(stream.at + 1000);
    const health = store.listFindings({ rule: HEALTH_RULES.storage });
    assert.equal(health.length, 1);
    assert.deepEqual([health[0].severity, health[0].agent, health[0].count], ['high', SELF, 1]);
    assert.equal(store.listGaps({}).filter((gap) => gap.detail === 'coverage degraded: storage full').length, 1);
    // With storage full no start and exit rows are written, but counters and findings still are.
    const outside = program(10, { name: 'newcomer', exe: '/opt/n', fingerprint: 'a'.repeat(64) });
    processor.agents.ensure('AchillesIDE/explorer', stream.at);
    processor.agents.update('AchillesIDE/explorer', { firstSeen: 1, learningUntil: 0 });
    feed(processor, [stream.snapshot([outside])]);
    assert.equal(store.countEvents(), 0);
    assert.equal(store.listFindings({ rule: 'new-program' }).length, 1);
    assert.equal(store.counterTotals().starts, 1);
});

test('a batch that the database refuses leaves nothing behind and the cursor where it was; the same batch then goes through', async (t) => {
    const { store, processor, stream } = await setup(t);
    const prog = program(10, { name: 'tool', fingerprint: 'a'.repeat(64) });
    const records = [stream.snapshot([prog]), stream.usage([])];
    const original = store.setCursor;
    store.setCursor = () => { throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' }); };
    assert.throws(() => feed(processor, records), /disk I\/O error/);
    store.setCursor = original;
    assert.equal(store.getCursor(), null);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 0);
    assert.deepEqual({ ...store.counterTotals() }, { starts: 0, exits: 0 });
    feed(processor, records);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1);
    assert.equal(store.counterTotals().starts, 1);
    assert.equal(store.getCursor().seq, records.at(-1).s);
});

test('an error inside a rule does not stop the batch or move the cursor back', async (t) => {
    const { store, processor, stream, fakes } = await setup(t);
    fakes.rules.evaluateRecordRules = (program) => { if (program.name === 'boom') throw new Error('rule bug'); return []; };
    const boom = program(10, { name: 'boom', fingerprint: 'a'.repeat(64) });
    const fine = program(11, { name: 'fine', fingerprint: 'b'.repeat(64) });
    feed(processor, [stream.snapshot([boom, fine])]);
    assert.equal(processor.status().errors, 1);
    assert.equal(store.getCursor().seq, 1);
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1, 'the other program was still learned');
});

test('maintenance applies the retention periods of the settings to what the records stored', async (t) => {
    const { store, processor, stream } = await setup(t);
    feed(processor, [stream.snapshot([program(10, { name: 'tool', fingerprint: 'a'.repeat(64) })]), stream.gap({ reason: 'overrun', scope: 'all', from: stream.at - 1000, to: stream.at })]);
    store.upsertFinding({ agent: 'a/b', rule: 'R1', key: 'old', severity: 'low', title: 'T', at: stream.at - 500 * MS_DAY });
    const old = store.listFindings({})[0];
    store.setFindingStatus(old.id, 'dismissed');
    const result = processor.maintain(stream.at + 40 * MS_DAY, { retain: true });
    assert.equal(result.removed.counters, 1, 'the hourly counter is older than 30 days');
    assert.equal(result.removed.findings, 1);
    assert.equal(result.removed.gaps, 0, 'gaps are kept for 13 months');
    assert.equal(store.countKnown('AchillesIDE/explorer'), 1, 'the normal list is permanent');
});

test('an agent that an administrator configured before it ever ran learns from its first program, not from the day it was configured', async (t) => {
    const { store, processor, stream } = await setup(t);
    const agent = 'AchillesIDE/gitAgent';
    processor.agents.ensure(agent, stream.at);
    processor.agents.update(agent, { mode: 'strict', exceptions: ['R4'] });
    assert.equal(store.getAgent(agent).firstSeen, null);
    assert.equal(store.getAgent(agent).learningUntil, null, 'configuring opens no window');
    stream.advance(3 * MS_DAY);
    feed(processor, [stream.snapshot([program(10, { agent, name: 'tool', fingerprint: 'a'.repeat(64) })])]);
    const row = store.getAgent(agent);
    assert.equal(row.firstSeen, stream.at);
    assert.equal(row.learningUntil, stream.at + 24 * MS_HOUR);
    assert.deepEqual(row.exceptions, ['R4'], 'what was configured is kept');
    feed(processor, [stream.advance(MS_HOUR).started(program(11, { agent, name: 'second', fingerprint: 'b'.repeat(64) }))]);
    assert.equal(store.countFindings(), 0, 'both programs were learned');
    assert.equal(store.countKnown(agent), 2);
});

test('after a restart the same program is judged the same way: R6 keeps its meaning of "outside the normal list"', async (t) => {
    const { store, processor, stream, fakes, clock } = await setup(t);
    feed(processor, [stream.snapshot([program(1, { name: 'seed', fingerprint: '0'.repeat(64) })])]);
    stream.set(clock.now() + 2 * MS_DAY);
    const miner = program(30, { name: 'miner', exe: '/opt/miner', fingerprint: '5'.repeat(64) });
    feed(processor, [stream.snapshot([miner])]);
    fakes.busy.add(`${miner.pid}:${miner.start}`);
    feed(processor, [stream.advance(10_000).usage([[30, 300, 1, 100, 1]])]);
    assert.equal(store.listFindings({ rule: 'R6' }).length, 1);
    // A new processor (a restart of the core) sees the same program in the next snapshot, still outside the list.
    const again = createProcessor({ store, rules: fakes.rules, baseline: fakes.baseline, self: SELF, now: clock.now });
    again.processBatch(asItems([stream.advance(60_000).snapshot([miner])]));
    again.processBatch(asItems([stream.advance(10_000).usage([[30, 300, 1, 200, 1]])]));
    assert.equal(store.listFindings({ rule: 'R6' })[0].count, 2, 'the finding is found again, not lost');
});

test('rollback preserves the committed start for a retried fingerprint and exit', async (t) => {
    const requests = [];
    const { store, processor, stream, fakes } = await setup(t, { processorOptions: { scans: { request: (r) => { requests.push(r.which); return { events: [] }; } } } });
    const prog = program(70, { name: 'transient' });
    fakes.hitsFor.set('transient', [{ rule: 'R2', severity: 'high', title: 'test', facts: {} }]);
    feed(processor, [stream.started(prog)]);
    const fingerprint = stream.fingerprint(prog, 'exe', 'a'.repeat(64));
    const original = store.setCursor;
    store.setCursor = () => { throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' }); };
    assert.throws(() => feed(processor, [fingerprint]), /disk I\/O/);
    store.setCursor = original;
    assert.equal(processor.status().pending, 1);
    assert.equal(processor.status().orphans, 0);
    feed(processor, [fingerprint, stream.exited(prog)]);
    assert.equal(store.listFindings({ rule: 'R2' }).length, 1);
    assert.deepEqual({ ...store.counterTotals() }, { starts: 1, exits: 1 });
    assert.equal(processor.status().orphans, 0);
    assert.equal(requests.length, 2, 'scan requested on failed and retried transaction');
});

test('R6 is reconsidered when an administrator enables it for a busy process', async (t) => {
    const { store, processor, stream, fakes, clock } = await setup(t);
    feed(processor, [stream.started(program(1, { name: 'seed', fingerprint: '0'.repeat(64) }))]);
    stream.set(clock.now() + 2 * MS_DAY);
    const prog = program(80, { name: 'busy', fingerprint: '1'.repeat(64) });
    feed(processor, [stream.started(prog)]);
    fakes.busy.add(`${prog.pid}:${prog.start}`);
    processor.agents.update('AchillesIDE/explorer', { r6Enabled: false });
    feed(processor, [stream.usage([[80, 800, 1, 200]])]);
    assert.equal(store.listFindings({ rule: 'R6' }).length, 0);
    processor.agents.update('AchillesIDE/explorer', { r6Enabled: true });
    feed(processor, [stream.usage([[80, 800, 1, 250]]), stream.usage([[80, 800, 1, 260]])]);
    assert.equal(store.listFindings({ rule: 'R6' })[0].count, 1);
});
