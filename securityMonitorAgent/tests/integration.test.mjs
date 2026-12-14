// The monitor's parts wired together with the real rule and baseline modules, the stream fixtures that the real Ploinky
// sampler produced, and a local stand-in for the Router: A4, A5, A14 and A29 as far as they are decided in this agent.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { createProcessor } from '../lib/processor.mjs';
import * as rules from '../lib/rules.mjs';
import { MS_DAY, MS_HOUR, databasePath } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import { startCore } from '../server/core.mjs';
import { createSigner, startFakeRouter, until } from './fakeRouter.mjs';
import { fixtureManifest, readFixture, routerView } from './fixtureHelpers.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const SELF = 'AchillesIDE/securityMonitorAgent';
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_agents_list', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const FAST = { initialMs: 10, maxMs: 40, throttledMs: 40, reconnectMs: 5 };

function summary(store) {
    return {
        counters: { ...store.counterTotals() },
        known: store.listAgents().map((agent) => [agent.agent, store.countKnown(agent.agent)]),
        findings: store.listFindings({ limit: 500 }).map((finding) => `${finding.agent}|${finding.rule}|${finding.severity}`).sort(),
        gaps: store.countGaps(),
        cursor: store.getCursor(),
    };
}

async function reference(t, records, { seedRevisions = [] } = {}) {
    const directory = await tempDir(t);
    const clock = createClock(records[0].at);
    const store = openStore({ path: path.join(directory, 'ref.sqlite'), now: clock.now });
    t.after(() => store.close());
    for (const entry of seedRevisions) store.recordPolicySent(entry);
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now });
    processor.processBatch(asItems(records, { firstUnnumbered: true }));
    processor.tick(records.at(-1).at + 60_000);
    return { store, processor };
}

const SESSION_REVISIONS = [
    { revision: 1, off: [], scanPrivateHome: [], at: 1 },
    { revision: 2, off: ['AchillesIDE/roboWorkAgent'], scanPrivateHome: [], at: 2 },
    { revision: 3, off: [], scanPrivateHome: ['local-llms/local-llm'], at: 3 },
];

test('the fixtures come from the real sampler at a named Ploinky commit', () => {
    const manifest = fixtureManifest();
    assert.match(manifest.ploinkyCommit, /^[0-9a-f]{40}$/);
    assert.equal(manifest.ploinkyCommit, 'dbd7561e1dde9df9be88731755b590bfa5ab5fe4');
    assert.deepEqual(manifest.ploinkyDirty, [], 'the sampler and its kit had no local changes');
    for (const [name, info] of Object.entries(manifest.files)) assert.equal(readFixture(name).length, info.records, name);
});

test('the recorded session: the planted program, the program replaced by exec and the foreign switch list are findings; the quiet fleet is not', async (t) => {
    const records = readFixture('session.ndjson');
    const { store, processor } = await reference(t, records, { seedRevisions: SESSION_REVISIONS });
    const found = store.listFindings({ limit: 100 }).map((finding) => [finding.agent, finding.rule, finding.severity]);
    assert.deepEqual(found.sort(), [
        ['AchillesIDE/explorer', 'R2', 'high'],
        ['AchillesIDE/explorer', 'R7', 'high'],
        ['AchillesIDE/roboWorkAgent', 'R2', 'high'],
        ['unknown', 'foreign-policy', 'high'],
    ].sort());
    assert.equal(processor.status().errors, 0);
    assert.equal(processor.status().orphans, 0);
    // Ploinky's own programs and every agent are on the normal list; the switched-off interval is a stored gap.
    assert.deepEqual(store.listAgents().map((agent) => agent.agent), ['AchillesIDE/explorer', 'AchillesIDE/roboWorkAgent', 'local-llms/local-llm', 'ploinky']);
    assert.equal(store.listGaps({}).some((gap) => gap.reason === 'monitoring-off' && gap.scope === 'AchillesIDE/roboWorkAgent' && gap.to > gap.from), true);
    assert.deepEqual(store.getAgent('AchillesIDE/roboWorkAgent').mode, 'relaxed');
});

test('R6 on the recorded six busy minutes of local-llm: off by default for it, firing once when an administrator turns it on, and not for a program that was learned', async (t) => {
    const records = readFixture('session.ndjson');
    // The agent has been known for long: its programs are judged against the list, not learned.
    async function run({ r6, learned = false }) {
        const directory = await tempDir(t);
        const clock = createClock(records[0].at);
        const store = openStore({ path: path.join(directory, `r6-${r6}-${learned}.sqlite`), now: clock.now });
        t.after(() => store.close());
        for (const entry of SESSION_REVISIONS) store.recordPolicySent(entry);
        const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now });
        processor.agents.ensure('local-llms/local-llm', records[0].at);
        if (!learned) processor.agents.update('local-llms/local-llm', { firstSeen: 1, learningUntil: 0 });
        if (r6 !== undefined) processor.agents.update('local-llms/local-llm', { r6Enabled: r6 });
        processor.processBatch(asItems(records, { firstUnnumbered: true }));
        return store.listFindings({ rule: 'R6' });
    }
    assert.deepEqual(await run({}), [], 'off by default for local-llm');
    const on = await run({ r6: true });
    assert.equal(on.length, 1);
    assert.deepEqual([on[0].agent, on[0].severity, on[0].count, on[0].program.name], ['local-llms/local-llm', 'high', 1, 'llama-server']);
    assert.deepEqual(await run({ r6: true, learned: true }), [], 'a program on the normal list is outside the rule, whatever it uses');
});

test('A29 on the sampler\'s own replay: the records a real subscriber got after its cursor, applied after the ones before it, equal one straight run', async (t) => {
    const source = readFixture('replay-source.ndjson');
    const replayed = readFixture('reconnect-replay.ndjson');
    const [epoch, seq] = fixtureManifest().cursorOfReplay.split('.');
    const cursor = { epoch, seq: Number(seq) };
    assert.equal(replayed[0].t, 'hello');
    assert.equal(replayed[0].s, cursor.seq, 'the hello of a reconnect carries the position it continues after');
    assert.ok(replayed.slice(1).every((record) => record.s > cursor.seq), 'and everything after it is later');
    const before = source.filter((record, index) => index === 0 || record.s <= cursor.seq);
    const straight = await reference(t, source);
    const directory = await tempDir(t);
    const clock = createClock(source[0].at);
    const store = openStore({ path: path.join(directory, 'split.sqlite'), now: clock.now });
    t.after(() => store.close());
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now });
    processor.processBatch(asItems(before, { firstUnnumbered: true }));
    assert.deepEqual(store.getCursor(), cursor);
    processor.processBatch(asItems(replayed, { firstUnnumbered: true }));
    // The same replay delivered a second time, as after a connection that dropped while it was being read.
    processor.processBatch(asItems(replayed.slice(1)));
    processor.tick(source.at(-1).at + 60_000);
    assert.equal(processor.status().duplicates, replayed.length - 1);
    assert.deepEqual(summary(store), summary(straight.store));
    assert.equal(store.getCursor().seq, source.at(-1).s);
});

test('the sampler\'s own gap for an unusable cursor is stored once and moves the cursor to the new epoch', async (t) => {
    const restart = readFixture('reconnect-gap.ndjson');
    const [hello, gap] = restart;
    assert.deepEqual([hello.t, gap.t, gap.reason, gap.from, hello.s === gap.s], ['hello', 'gap', 'router-restarted', null, true]);
    const { store, processor } = await reference(t, restart);
    assert.deepEqual(store.listGaps({}).map((entry) => [entry.reason, entry.scope, entry.from]), [['router-restarted', 'all', null]]);
    assert.deepEqual(store.getCursor(), { epoch: restart.at(-1).e, seq: restart.at(-1).s });
    assert.equal(processor.status().errors, 0);
    // Fresh snapshot after the gap: the programs it lists are new.
    assert.ok(store.countKnown('AchillesIDE/explorer') >= 1);
});

test('the sampler\'s own hello for a deployment it cannot read: nothing but a stored reason, no cursor, no stream gap', async (t) => {
    const records = readFixture('unsupported.ndjson');
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].t, records[0].supported, records[0].e, records[0].s], ['hello', false, null, 0]);
    const { store } = await reference(t, records);
    assert.equal(store.getCursor(), null);
    assert.deepEqual([store.getMeta('deployment').supported, store.getMeta('deployment').reason], [false, 'the Router is not running inside a Ploinky Box']);
    assert.equal(store.countGaps(), 0);
});

async function coreWithRouter(t, { onStream, onPost, seed = [], coreOptions = {} } = {}) {
    const directory = await tempDir(t);
    const env = { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: `agent:${SELF}` };
    if (seed.length) {
        const seeded = openStore({ path: databasePath(env) });
        for (const entry of seed) seeded.recordPolicySent(entry);
        seeded.close();
    }
    const router = await startFakeRouter(t, { onStream, onPost });
    const signer = createSigner();
    const core = await startCore({
        env: { ...env, ...router.env }, signImpl: signer.sign, rules, baseline, backoff: FAST, timers: false, startStream: false,
        streamOptions: { idleTimeoutMs: 5000 }, ...coreOptions,
    });
    t.after(() => core.stop());
    return { core, router, directory };
}

test('A29: after a dropped connection the replay, even one that overlaps, produces no duplicate rows; a new epoch stores its gap', async (t) => {
    const session = readFixture('session.ndjson');
    const restart = readFixture('reconnect-gap.ndjson');
    let ref;
    const { core, router } = await coreWithRouter(t, {
        seed: SESSION_REVISIONS,
        onStream: (stream) => {
            if (stream.index === 1) {
                // The first connection drops after a part of the stream.
                stream.send(...session.slice(0, 80));
                setTimeout(() => stream.destroy(), 20);
            } else if (stream.index === 2) {
                // The Router replays from five records before the cursor (more than a real Router would).
                stream.send(...routerView(session, stream.cursor, { overlap: 5 }));
                setTimeout(() => stream.end(), 20);
            } else {
                stream.send(...restart);
            }
        },
    });
    ref = await reference(t, session, { seedRevisions: SESSION_REVISIONS });
    core.client.start();
    await until(() => router.streams >= 3 && core.processor.cursor?.epoch === restart.at(-1).e, { timeoutMs: 8000, label: 'all three connections' });
    const gets = router.requests.filter((request) => request.method === 'GET').map((request) => request.query);
    assert.equal(gets[0], '?follow=1');
    assert.match(gets[1], /^\?follow=1&after=1111111111111111\.\d+$/);
    // Everything of the session was applied once: the same state as processing it straight through.
    core.processor.tick(session.at(-1).at + 60_000);
    const live = summary(core.store);
    const straight = summary(ref.store);
    assert.deepEqual(live.counters, straight.counters);
    assert.deepEqual(live.findings.filter((entry) => !entry.includes('foreign-policy')), straight.findings.filter((entry) => !entry.includes('foreign-policy')));
    assert.ok(core.processor.status().duplicates >= 5, 'the overlap was seen and dropped');
    // The gap that answers the new epoch was stored, and the cursor follows the new epoch.
    const gaps = core.store.listGaps({});
    assert.equal(gaps.filter((gap) => gap.reason === 'router-restarted' && gap.scope === 'all').length, 1);
    assert.equal(gaps.length, straight.gaps + 1);
    assert.equal(core.store.getCursor().epoch, restart.at(-1).e);
});

test('A4: the list is posted before every open and after every change; records of an agent that is off are dropped', async (t) => {
    const session = readFixture('session.ndjson');
    const robo = 'AchillesIDE/roboWorkAgent';
    const streams = [];
    const { core, router } = await coreWithRouter(t, {
        onStream: (stream) => {
            streams.push(stream);
            // The Router here does not enforce the switch: it keeps sending the records of every agent.
            stream.send(...routerView(session.slice(0, stream.index === 1 ? 60 : 400), stream.cursor));
        },
    });
    core.client.start();
    await until(() => core.processor.cursor?.seq >= session[59].s, { label: 'the first records' });
    assert.ok(core.store.countKnown(robo) > 0, 'before the switch the agent is monitored');
    const knownBefore = core.store.countKnown(robo);
    const countersBefore = core.store.db.prepare('SELECT COUNT(*) AS n FROM counters WHERE agent = ?').get(robo).n;
    const result = await core.dispatch({ op: 'security_monitor_agent_monitoring_set', args: { agent: robo, enabled: false }, actor: admin });
    assert.equal(result.changed, true);
    assert.equal(result.policy.state, 'sent');
    assert.deepEqual(router.policy.off, [robo], 'sent to the Router right after the change');
    assert.equal(core.store.listAudit({ action: 'agent.monitoring_off' })[0].actor.name, 'ana');
    // The Router goes on sending the agent's records, a snapshot of them included; none of it is stored.
    const cut = session.findIndex((record, index) => index > 60 && record.t === 'snapshot' && record.programs.some((program) => program.owner.agent === robo)) + 1;
    assert.ok(cut > 60, 'the fixture has a later snapshot that lists the agent');
    streams[0].send(...session.slice(60, cut));
    await until(() => core.processor.cursor.seq >= session[cut - 1].s, { label: 'records after the switch' });
    assert.ok(core.processor.status().droppedOff > 0, 'the records were seen and dropped');
    assert.equal(core.store.countKnown(robo), knownBefore);
    assert.equal(core.store.db.prepare('SELECT COUNT(*) AS n FROM counters WHERE agent = ?').get(robo).n, countersBefore);
    assert.equal(core.processor.status().live, core.processor.status().live);
    // A new connection: the list is posted first, and carries the switch.
    streams[0].end();
    await until(() => router.streams >= 2, { label: 'the next connection' });
    const order = router.requests.map((request) => request.method);
    for (let index = 0; index < order.length; index += 1) if (order[index] === 'GET') assert.equal(order[index - 1], 'POST', `request ${index}`);
    const posts = router.requests.filter((request) => request.method === 'POST').map((request) => JSON.parse(request.body));
    assert.ok(posts.length >= 3, 'once before each open and once for the change');
    assert.deepEqual(posts.map((post) => post.revision), posts.map((_, index) => index + 1), 'revisions only grow');
    assert.ok(posts.slice(1).every((post) => JSON.stringify(post.off) === JSON.stringify([robo])), 'the switch is in every list after the change');
    // The private-home scan setting rides in the same `policy` request.
    const scan = await core.dispatch({ op: 'security_monitor_settings_update', args: { privateHomeScan: { [robo]: true } }, actor: admin });
    assert.equal(scan.policy.state, 'sent');
    assert.deepEqual(router.policy.scanPrivateHome, [robo]);
    assert.deepEqual(router.policy.off, [robo], 'the switch is still in the list that carries it');
    // Switching on again is posted as well, and opens a one-hour learning window.
    const on = await core.dispatch({ op: 'security_monitor_agent_monitoring_set', args: { agent: robo, enabled: true }, actor: admin });
    assert.equal(on.changed, true);
    assert.deepEqual(router.policy.off, []);
    assert.deepEqual(router.policy.scanPrivateHome, [robo]);
    const row = core.store.getAgent(robo);
    assert.equal(row.monitoring, true);
    assert.equal(row.learningReason, 'monitoring-switched-on');
    assert.equal(row.learningUntil, Math.max(row.learningUntil, Date.now() + 1), 'a window that is still open at the clock of the call');
    assert.deepEqual(core.store.listAudit({}).map((entry) => entry.action).slice(0, 3), ['agent.monitoring_on', 'settings.update', 'agent.monitoring_off']);
});

test('A5: a foreign holder and a switch list the monitor did not set each raise one High finding, and the monitor puts its own list back', async (t) => {
    const foreignPolicy = { revision: 500, off: ['AchillesIDE/explorer'], scanPrivateHome: [] };
    const { core, router } = await coreWithRouter(t, {
        onStream: (stream) => {
            const at = Date.now();
            const base = { e: 'aaaa1111aaaa1111', at, schema: 1, supported: true, intervalMs: 1000 };
            if (stream.index === 1) {
                stream.send({ t: 'hello', s: 0, holders: [SELF, 'Other/agent'], policy: null, ...base });
                // The other holder's list is the one in force in the Router when the hello says so.
                setTimeout(() => { router.policy = { ...foreignPolicy, setBy: 'agent:Other/agent', at: Date.now() }; stream.send({ t: 'hello', s: 1, holders: [SELF, 'Other/agent'], policy: foreignPolicy, ...base }); }, 30);
                setTimeout(() => stream.send({ t: 'hello', s: 2, holders: [SELF, 'Other/agent'], policy: foreignPolicy, ...base }), 60);
            } else stream.send({ t: 'hello', s: 2, holders: [SELF, 'Other/agent'], policy: router.policy, ...base });
        },
    });
    core.client.start();
    await until(() => core.store.listFindings({ rule: 'foreign-policy' }).length === 1 && core.processor.cursor?.seq === 2, { label: 'the foreign list' });
    const holder = core.store.listFindings({ rule: 'foreign-grant-holder' });
    const policy = core.store.listFindings({ rule: 'foreign-policy' });
    assert.deepEqual(holder.map((finding) => [finding.agent, finding.severity]), [['Other/agent', 'high']]);
    assert.deepEqual(policy.map((finding) => finding.severity), ['high']);
    assert.equal(core.store.countFindings(), 2, 'one finding each, however often the hello says it');
    // The monitor said its own list again, with a revision above the foreign one.
    await until(() => router.policy?.revision > 500, { label: 'the list put back' });
    assert.deepEqual(router.policy.off, []);
});

// A day of two shell loops that each start `sleep 0.1` again and again, as the stream reports it: the shells are in the
// first snapshot, every sleep is a started, a fingerprint and an exited record. `sleepFrom` is when the sleeps begin.
async function recordedDay(t, { pairs, spacing, sleepFrom = 0 }) {
    const directory = await tempDir(t);
    const start = Date.parse('2026-12-10T00:00:00Z');
    const clock = createClock(start);
    const store = openStore({ path: path.join(directory, 'day.sqlite'), now: clock.now });
    t.after(() => store.close());
    const processor = createProcessor({ store, rules, baseline, self: SELF, now: clock.now });
    // One hour of learning, so that the rest of the day is judged against the list.
    store.writeSettings({ ...store.readSettings(), learningWindowHours: 1 });
    processor.setSettings(store.readSettings());
    const [first] = readFixture('session.ndjson').filter((record) => record.t === 'started' && record.program.name === 'sleep');
    const program = (pid, startTick, extra = {}) => ({ ...structuredClone(first.program), pid, ppid: 1, start: startTick, gen: 1, ...extra });
    const shells = ['/code/loop-a.sh', '/code/loop-b.sh'].map((script, index) => program(1000 + index, 1000 + index, {
        name: 'sh', cmd: { text: `sh ${script}`, rawLength: 20, args: 1, truncated: false },
        exe: { path: '/usr/bin/sh', deleted: false, dirWorldWritable: false, location: 'agent-root', fingerprint: { sha256: 'a'.repeat(64), bytes: 1 } },
        script: { status: 'found', path: script, dirWorldWritable: false, location: 'code', fingerprint: { sha256: String(index + 1).repeat(64), bytes: 1 } },
    }));
    const sleepFile = { path: '/usr/bin/sleep', deleted: false, dirWorldWritable: false, location: 'agent-root' };
    const epoch = '9999aaaa9999aaaa';
    let seq = 0;
    const record = (type, at, fields) => { seq += 1; return { t: type, e: epoch, s: seq, at, ...fields }; };
    processor.processBatch([
        { record: record('hello', start, { schema: 1, supported: true, holders: [SELF], policy: null }), unnumbered: true },
        { record: record('snapshot', start, { asOf: seq, part: 1, parts: 1, programs: shells }), unnumbered: false },
    ]);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = store.storageUsage().liveBytes;
    const batch = [];
    let pid = 5000;
    const flush = () => { if (batch.length) processor.processBatch(batch.splice(0).map((entry) => ({ record: entry, unnumbered: false }))); };
    const begin = start + sleepFrom;
    const started = Date.now();
    for (let index = 0; index < pairs; index += 1) {
        for (let loop = 0; loop < 2; loop += 1) {
            const at = begin + index * spacing + loop * 50;
            pid += 1;
            const sleeper = program(pid, pid * 10, { name: 'sleep', cmd: { text: 'sleep 0.1', rawLength: 9, args: 1, truncated: false }, exe: { ...sleepFile }, ppid: shells[loop].pid });
            batch.push(record('started', at, { program: sleeper }));
            batch.push(record('fingerprint', at + 5, { id: { pid, start: pid * 10, gen: 1 }, which: 'exe', sha256: 'b'.repeat(64), bytes: 1000 }));
            batch.push(record('exited', at + 105, { id: { pid, start: pid * 10, gen: 1 } }));
        }
        if (index % 500 === 499) {
            flush();
            const at = begin + index * spacing;
            // The shells themselves are idle: their cumulative CPU grows slowly.
            processor.processBatch([{ record: record('usage', at, { samples: shells.map((shell) => [shell.pid, shell.start, 1, index / 1000, 1000]), sampledAt: at }), unnumbered: false }]);
        }
        if (index % 3000 === 2999) processor.tick(begin + index * spacing + 10_000);
    }
    flush();
    processor.tick(begin + pairs * spacing + 60_000);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const after = store.storageUsage().liveBytes;
    t.diagnostic(`${pairs * 2} start and exit pairs in ${((Date.now() - started) / 1000).toFixed(1)} s; database ${before} -> ${after} bytes (+${after - before})`);
    return { store, processor, before, after, growth: after - before };
}

test('A14: a recorded day of two sleep 0.1 loops (about 170,000 start and exit pairs) grows the database by less than 5 MiB, the counters hold the totals and nothing is raised', async (t) => {
    const pairs = 85_000;
    const { store, processor, growth } = await recordedDay(t, { pairs, spacing: Math.floor(MS_DAY / pairs) });
    assert.ok(growth < 5 * 1024 * 1024, `the database grew by ${growth} bytes`);
    const sleeps = store.db.prepare("SELECT SUM(starts) AS starts, SUM(exits) AS exits, COUNT(*) AS rows FROM counters WHERE key LIKE '%' || ? || '%'").get('b'.repeat(64));
    assert.equal(sleeps.starts, pairs * 2, 'every start is in the counters');
    assert.equal(sleeps.exits, pairs * 2, 'every exit is in the counters');
    assert.ok(sleeps.rows >= 24 && sleeps.rows <= 25, `one row per hour of the day: ${sleeps.rows}`);
    assert.equal(store.countFindings(), 0, 'no finding');
    assert.equal(store.countEvents(), 0, 'a known program leaves no start and exit rows');
    assert.equal(processor.status().errors, 0);
    assert.equal(processor.status().live, 2, 'the two shells are still running and nothing else is held');
});

test('A14 control: the same loops from a program that is not on the list do grow the database, so the measure can fail', async (t) => {
    const { store, growth } = await recordedDay(t, { pairs: 3000, spacing: 1000, sleepFrom: 2 * MS_HOUR });
    assert.ok(store.countEvents() >= 12_000, `rows of starts and exits: ${store.countEvents()}`);
    assert.ok(growth > 300 * 1024, `growth ${growth}`);
    assert.deepEqual(store.listFindings({}).map((finding) => [finding.rule, finding.severity, finding.count]), [['new-program', 'medium', 6000]]);
});

test('the contract differences of the stream are real: a snapshot carries its fingerprints inside, and the started record never does', () => {
    const session = readFixture('session.ndjson');
    const started = session.find((record) => record.t === 'started');
    assert.equal(started.program.exe.fingerprint, undefined);
    assert.ok(session.filter((record) => record.t === 'started').every((record) => !record.program.exe.fingerprint && !record.program.script.fingerprint));
    const snapshot = session.filter((record) => record.t === 'snapshot').at(-1);
    assert.ok(snapshot.programs.length > 0 && snapshot.programs.every((program) => program.exe.fingerprint), 'a later snapshot lists the answers it already has');
    assert.equal(MS_HOUR, 3_600_000);
});
