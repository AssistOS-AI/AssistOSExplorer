// Review fix batch 1, CORE access, credential and recovery findings (I2, A1, A5, N3, the scan-coverage banner). Each test
// asserts the required outcome; the I2 and A1 tests are the reviewer's reproductions (repro/maxsafe.mjs,
// probe/policy-overflow.mjs).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import * as ipcModule from '../lib/ipc.mjs';
import { bannersFor } from '../lib/ops/status.mjs';
import * as rules from '../lib/rules.mjs';
import { MAX_POLICY_ENTRIES } from '../lib/settings.mjs';
import { openStore } from '../lib/store.mjs';
import * as streamClientModule from '../lib/streamClient.mjs';
import { startCore } from '../server/core.mjs';
import { createSupervisor, makeRuntime } from '../server/supervisor.mjs';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { asItems, createStream } from './streamRecords.mjs';

// Namespace imports, so that a name this batch adds fails its own tests rather than the whole file.
const { IPC_ADMIN_SECRET_ENV, IPC_INTERNAL_SECRET_ENV, IPC_SECRET_ENV, IPC_SOCKET_ENV, callIpc, startIpcServer } = ipcModule;
const { canonicalPolicy, createStreamClient, POLICY_ADOPT_MAX } = streamClientModule;
const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
// What any process that holds a secret can send: a well-formed administrator actor with no verified invocation behind it.
const forgedAdmin = { kind: 'user', user: { id: 'x', username: 'x', roles: ['admin'] }, invocation: { subject: 'x', tool: 'x', actor: { kind: 'user', roles: ['admin'] } } };
const internal = { kind: 'internal', name: 'scanner' };
const ENV = (directory) => ({ SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' });

async function openCore(t, options = {}) {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const clock = createClock();
    const core = await startCore({ env: ENV(directory), now: clock.now, rules, baseline, startStream: false, timers: false, ...options });
    t.after(() => core.stop());
    return { core, directory, clock, call: (op, args = {}, actor = admin) => core.dispatch({ op, args, actor }) };
}

// ----- I2 -----

function policyRouter(held) {
    const state = { held, posts: [] };
    state.fetchImpl = async (_url, init) => {
        if (init.method === 'GET') return new Response('', { status: 500 });
        const body = JSON.parse(Buffer.from(init.body).toString());
        state.posts.push(body.revision);
        if (!Number.isSafeInteger(body.revision) || body.revision < 1) return new Response(JSON.stringify({ error: 'invalid_policy' }), { status: 400 });
        if (state.held && body.revision <= state.held.revision) return new Response(JSON.stringify({ error: 'stale_policy_revision', policy: state.held }), { status: 409 });
        state.held = { revision: body.revision, off: body.off, scanPrivateHome: body.scanPrivateHome };
        return new Response(JSON.stringify({ ok: true, policy: state.held }), { status: 200 });
    };
    return state;
}

function clientWith(router, store, foreign) {
    return createStreamClient({
        env: { PLOINKY_INTERNAL_ROUTER_URL: 'http://router' }, fetchImpl: router.fetchImpl, signImpl: () => 'sig', sleep: async () => {},
        getPolicy: () => ({ off: [], scanPrivateHome: [] }),
        policyLog: { floor: () => store.policyFloor(), raise: (revision) => store.raisePolicyFloor(revision), record: (entry) => store.recordPolicySent(entry), lookup: (revision) => store.policySent(revision) },
        getCursor: () => null, handleBatch: async () => {}, onForeignPolicy: ({ policy }) => foreign.push(policy.revision),
    });
}

test('I2: a foreign revision of MAX_SAFE_INTEGER is not adopted, the foreign list is reported, and the monitor publishes again after a Router restart', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const store = openStore({ path: path.join(directory, 'm.sqlite') });
    t.after(() => store.close());
    store.recordPolicySent({ revision: 3, off: [], scanPrivateHome: [], at: 1 });
    const router = policyRouter({ revision: Number.MAX_SAFE_INTEGER, off: ['AchillesIDE/victim'], scanPrivateHome: [] });
    const foreign = [];
    const client = clientWith(router, store, foreign);
    await assert.rejects(client.publishPolicy(), (error) => error.code === 'policy_revision_exhausted');
    assert.deepEqual(router.posts, [4], 'one attempt, never an unsafe revision');
    assert.deepEqual(foreign, [Number.MAX_SAFE_INTEGER], 'the foreign list is reported');
    assert.ok(store.policyFloor() <= POLICY_ADOPT_MAX, `the floor stays in range: ${store.policyFloor()}`);
    // While that list is in force nothing more is posted (coordinator decision): no revision is spent per retry.
    await assert.rejects(client.publishPolicy(), (error) => error.code === 'policy_revision_exhausted');
    assert.deepEqual(router.posts, [4]);
    assert.equal(client.status().policy.notApplied, true);
    // The Router restarts and holds no list; its hello says so (policy null), and the next publish goes through.
    router.held = null;
    router.posts.length = 0;
    assert.equal(client.noteEcho({ state: 'missing' }), true);
    const sent = await client.publishPolicy();
    assert.equal(router.posts.length, 1);
    assert.ok(Number.isSafeInteger(router.posts[0]) && router.posts[0] <= POLICY_ADOPT_MAX + 1);
    assert.equal(sent.revision, router.posts[0]);
});

test('I2: a floor that an earlier version persisted at MAX_SAFE_INTEGER is not used; a revision up to the adoption bound is adopted as before', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const store = openStore({ path: path.join(directory, 'm.sqlite') });
    t.after(() => store.close());
    store.setMeta('policy_floor', Number.MAX_SAFE_INTEGER);
    store.db.prepare('INSERT INTO policy_sent (revision, off, scan_private_home, at) VALUES (?, ?, ?, ?)').run(Number.MAX_SAFE_INTEGER, '[]', '[]', 1);
    assert.ok(store.policyFloor() <= POLICY_ADOPT_MAX, `legacy floor ignored: ${store.policyFloor()}`);
    const router = policyRouter({ revision: 1000, off: [], scanPrivateHome: [] });
    const foreign = [];
    await clientWith(router, store, foreign).publishPolicy();
    assert.equal(router.posts.at(-1), 1001, 'a foreign revision with room is adopted and passed');
});

test('I2: a hello whose policy is null (the Router restarted) resets the floor; the revisions sent before stay recognisable as the monitor\'s', async (t) => {
    const { core } = await openCore(t);
    core.store.recordPolicySent({ revision: 900, off: [], scanPrivateHome: [], at: 1 });
    assert.equal(core.store.policyFloor(), 900);
    const stream = createStream();
    core.processor.processBatch(asItems([stream.hello({ policy: null })]));
    assert.equal(core.store.policyFloor(), 0);
    assert.deepEqual(core.store.policySent(900)?.off, [], 'the history is kept');
    core.store.recordPolicySent({ revision: 1, off: [], scanPrivateHome: [], at: 2 });
    assert.ok(core.store.policySent(1), 'a revision sent after the reset is kept, not trimmed against the older, larger ones');
    assert.equal(core.store.policyFloor(), 1);
});

// ----- A1 -----

test('A1: a switch-off that would make the list longer than the Router accepts is refused before anything is written', async (t) => {
    const { core, call } = await openCore(t);
    for (let index = 0; index < MAX_POLICY_ENTRIES; index += 1) {
        const answer = await call('security_monitor_agent_monitoring_set', { agent: `fake/a${index}`, enabled: false });
        assert.equal(answer.changed, true);
    }
    const auditBefore = core.store.listAudit({ limit: 1000 }).length;
    await assert.rejects(call('security_monitor_agent_monitoring_set', { agent: 'fake/one-too-many', enabled: false }), (error) => error.code === 'policy_too_large');
    assert.equal(core.store.getAgent('fake/one-too-many'), null, 'no row');
    assert.equal(core.store.listAudit({ limit: 1000 }).length, auditBefore, 'no audit row');
    assert.doesNotThrow(() => canonicalPolicy({ off: core.store.offAgents(), scanPrivateHome: [] }), 'the stream can still open');
});

test('A1: a private-home opt-in that would pass the bound is refused whole; switching on an agent never seen creates no row', async (t) => {
    const { core, call } = await openCore(t);
    const many = Object.fromEntries(Array.from({ length: MAX_POLICY_ENTRIES + 1 }, (_, index) => [`fake/h${index}`, true]));
    await assert.rejects(call('security_monitor_settings_update', { privateHomeScan: many }), (error) => error.code === 'policy_too_large');
    assert.deepEqual(core.store.privateHomeAgents(), []);
    assert.equal(core.store.listAgents().length, 0);
    const on = await call('security_monitor_agent_monitoring_set', { agent: 'fake/never-seen', enabled: true });
    assert.equal(on.changed, false);
    assert.equal(core.store.getAgent('fake/never-seen'), null);
});

test('A1: rows for agents the stream never reported are bounded; agents it reported are not', async (t) => {
    const { core, call, clock } = await openCore(t);
    for (let index = 0; index < MAX_POLICY_ENTRIES; index += 1) await call('security_monitor_agent_learn_again', { agent: `fake/u${index}` });
    await assert.rejects(call('security_monitor_agent_mode_set', { agent: 'fake/u-extra', mode: 'relaxed' }), (error) => error.code === 'too_many_unseen_agents');
    assert.equal(core.store.getAgent('fake/u-extra'), null);
    // An agent the stream reported can always be configured.
    const stream = createStream({ at: clock.now() });
    const { program } = await import('./streamRecords.mjs');
    core.processor.processBatch(asItems([stream.started(program(10, { agent: 'fake/seen', fingerprint: 'a'.repeat(64) }))]));
    await assert.doesNotReject(call('security_monitor_agent_mode_set', { agent: 'fake/seen', mode: 'relaxed' }));
});

// ----- A5 -----

test('A5: the IPC server tells the caller class only from the secret that matched; two roles may not share a secret', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const socket = path.join(directory, 'run', 'c.sock');
    await assert.rejects(startIpcServer({ path: socket, secrets: { admin: 'same', internal: 'same' }, dispatch: async () => ({}) }), /distinct/);
    const seen = [];
    const ipc = await startIpcServer({ path: socket, secrets: { admin: 'adm-secret', internal: 'int-secret' }, dispatch: async (request) => { seen.push(request.access); return {}; } });
    t.after(() => ipc.close());
    assert.equal((await callIpc(socket, { id: 1, op: 'x', args: {}, access: 'admin' }, { secret: 'int-secret' })).ok, true);
    assert.equal((await callIpc(socket, { id: 2, op: 'x', args: {} }, { secret: 'adm-secret' })).ok, true);
    const wrong = await callIpc(socket, { id: 3, op: 'x', args: {} }, { secret: 'nope' });
    assert.equal(wrong.error.code, 'access_denied');
    assert.deepEqual(seen, ['internal', 'admin'], 'a role claimed in the message is ignored');
});

test('A5: the admin secret reaches only the tools (with the administrator check), the internal secret only the internal operations', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const socketPath = path.join(directory, 'run', 'core.sock');
    const { core } = await openCore(t, { socketPath, adminSecret: 'adm-secret', internalSecret: 'int-secret' });
    const ask = (secret, op, actor) => callIpc(socketPath, { id: 1, op, args: {}, actor }, { secret });
    assert.equal((await ask('adm-secret', 'security_monitor_status_get', admin)).ok, true);
    assert.equal((await ask('int-secret', 'scanner_next', internal)).ok, true);
    // A secret holder is trusted with its own class: the core cannot tell a forged, well-formed admin actor from a real one.
    assert.equal((await ask('adm-secret', 'security_monitor_status_get', forgedAdmin)).ok, true);
    const refusals = [
        await ask('int-secret', 'security_monitor_status_get', forgedAdmin),
        await ask('int-secret', 'security_monitor_agent_monitoring_set', admin),
        await ask('adm-secret', 'scanner_next', internal),
        await ask('adm-secret', 'security_monitor_status_get', { kind: 'user', user: { id: 'x', roles: ['admin'] } }),
    ];
    for (const answer of refusals) assert.equal(answer.error?.code, 'access_denied', JSON.stringify(answer));
    // The notifier's operations are gone with its wiring: the internal secret reaches nothing of them.
    assert.equal((await ask('int-secret', 'notify_agents_off', internal)).error?.code, 'unknown_operation');
    for (const answer of refusals) assert.ok(!JSON.stringify(answer).includes('secret'), 'no secret in an answer');
    assert.equal(core.store.offAgents().length, 0, 'nothing was switched off through the internal secret');
});

test('A5: in-process callers and a single test secret keep working; a single secret is the internal one', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    const socketPath = path.join(directory, 'run', 'core.sock');
    const { call } = await openCore(t, { socketPath, secret: 'only-secret' });
    await assert.doesNotReject(call('security_monitor_status_get'));
    assert.equal((await callIpc(socketPath, { id: 1, op: 'scanner_next', args: {}, actor: internal }, { secret: 'only-secret' })).ok, true);
    assert.equal((await callIpc(socketPath, { id: 2, op: 'security_monitor_status_get', args: {}, actor: admin }, { secret: 'only-secret' })).error.code, 'access_denied');
});

test('A5: the supervisor gives the core both secrets, the scanner only the internal one, the AgentServer only the admin one, and logs neither', async (t) => {
    const base = await tempDir(t, 'sm-fixaccess-');
    const started = [];
    const spawnImpl = (command, args, options) => {
        const child = new EventEmitter();
        child.kill = () => { queueMicrotask(() => child.emit('close', null, 'SIGTERM')); return true; };
        started.push({ args, env: options.env, child });
        return child;
    };
    const logs = [];
    const inherited = { [IPC_SECRET_ENV]: 'leaked', [IPC_ADMIN_SECRET_ENV]: 'leaked', [IPC_INTERNAL_SECRET_ENV]: 'leaked', KEEP: '1' };
    const runtime = makeRuntime({ base });
    const supervisor = createSupervisor({ spawnImpl, env: inherited, runtime, log: (line) => logs.push(line), delays: { initialMs: 1, maxMs: 2, stableMs: 10_000 } });
    const finished = supervisor.run();
    const byName = (name) => started.filter((entry) => entry.args.at(-1).endsWith(name)).at(-1).env;
    assert.notEqual(runtime.adminSecret, runtime.internalSecret);
    const core = byName('core.mjs');
    assert.equal(core[IPC_ADMIN_SECRET_ENV], runtime.adminSecret);
    assert.equal(core[IPC_INTERNAL_SECRET_ENV], runtime.internalSecret);
    assert.equal(core[IPC_SECRET_ENV], undefined);
    assert.equal(started.some((entry) => entry.args.at(-1).endsWith('notifier.mjs')), false, 'the notifier is not started');
    for (const name of ['scanner.mjs']) {
        const env = byName(name);
        assert.equal(env[IPC_SECRET_ENV], runtime.internalSecret, name);
        assert.equal(env[IPC_ADMIN_SECRET_ENV], undefined, name);
        assert.equal(env[IPC_INTERNAL_SECRET_ENV], undefined, name);
        assert.ok(!Object.values(env).includes(runtime.adminSecret), `${name} never sees the admin secret`);
    }
    const server = byName('AgentServer.sh');
    assert.equal(server[IPC_SECRET_ENV], runtime.adminSecret);
    assert.ok(!Object.values(server).includes(runtime.internalSecret), 'the tools never see the internal secret');
    for (const entry of started) {
        assert.equal(entry.env[IPC_SOCKET_ENV], runtime.socket);
        assert.equal(entry.env.KEEP, '1');
        assert.ok(!Object.values(entry.env).includes('leaked'), 'an inherited value never survives');
    }
    // A restart is logged, without any secret.
    started.find((entry) => entry.args.at(-1).endsWith('scanner.mjs')).child.emit('close', 1, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(logs.length >= 1);
    for (const line of logs) assert.ok(!line.includes(runtime.adminSecret) && !line.includes(runtime.internalSecret));
    started.find((entry) => entry.args.at(-1).endsWith('AgentServer.sh')).child.emit('close', 0, null);
    await finished;
    supervisor.cleanup();
});

// ----- N3 (store part) -----

test('N3: a raise of the severity moves notify_at, so a held finding raised by the AI is news again; a raise that changes nothing does not', async (t) => {
    const directory = await tempDir(t, 'sm-fixaccess-');
    let now = 1000;
    const store = openStore({ path: path.join(directory, 'm.sqlite'), now: () => now });
    t.after(() => store.close());
    const { id } = store.upsertFinding({ agent: 'AchillesIDE/dpuAgent', rule: 'R4', key: 'k', severity: 'medium', title: 'T', at: 1000 });
    assert.equal(store.getFinding(id).notifyAt, null);
    now = 5000;
    assert.equal(store.raiseFindingSeverity(id, 'high'), true);
    assert.equal(store.getFinding(id).notifyAt, 5000);
    assert.deepEqual(store.findingsFirstSeenSince(4000).map((finding) => finding.id), [id]);
    now = 9000;
    assert.equal(store.raiseFindingSeverity(id, 'high'), true, 'the row exists (the return value says only that)');
    assert.equal(store.raiseFindingSeverity(id, 'low'), true);
    assert.equal(store.getFinding(id).notifyAt, 5000, 'already High, and never lowered: not news again');
    assert.equal(store.getFinding(id).severity, 'high');
    assert.equal(store.raiseFindingSeverity('999999', 'high', 12_000), false, 'a row that is gone');
    const other = store.upsertFinding({ agent: 'AchillesIDE/dpuAgent', rule: 'R2', key: 'k', severity: 'low', title: 'T', at: 1000 }).id;
    store.raiseFindingSeverity(other, 'medium', 7000);
    assert.equal(store.getFinding(other).notifyAt, 7000, 'an explicit time is used');
});

// ----- Status banner -----

test('status: a scan coverage that the scanner reports as degraded shows a banner; a scanner health without coverage shows none', () => {
    const quiet = { stream: { connected: true, ageMs: 1 }, deployment: { supported: true }, coverage: { degraded: false }, storage: { nearlyFull: false } };
    const degraded = bannersFor({ ...quiet, scanner: { state: 'ok', coverage: { degraded: true, reasons: ['queue-full'], counts: { 'queue-full': 3 } } } });
    const banner = degraded.find((item) => item.code === 'scan-coverage-degraded');
    assert.ok(banner, JSON.stringify(degraded));
    assert.equal(banner.severity, 'medium');
    assert.match(banner.message, /queue-full/);
    assert.equal(bannersFor({ ...quiet, scanner: { state: 'ok' } }).some((item) => item.code === 'scan-coverage-degraded'), false);
    assert.equal(bannersFor({ ...quiet, scanner: { state: 'ok', coverage: { degraded: false, reasons: [], counts: {} } } }).length, 0);
    assert.doesNotThrow(() => bannersFor({ ...quiet, scanner: { state: 'ok', coverage: null } }));
});

// Removed with the e-mail wiring (owner decision 2026-12-11): the test 'status: csvmail_gave_up shows as a failed e-mail
// state ...' asserted emailStatusFrom and the email banners, which no longer exist; the absence is asserted in uiOnly.test.mjs.

// Coordinator decision (after review fix batch 1): with a foreign revision above the bound in force the stream opens anyway.
test('I2: a foreign MAX revision in force: the stream opens, one count per distinct foreign revision, no new revision per retry, a banner; a Router restart puts the monitor\'s list back and clears it', async (t) => {
    const { createSigner, startFakeRouter, until } = await import('./fakeRouter.mjs');
    const SELF = 'AchillesIDE/securityMonitorAgent';
    const opened = [];
    let position = 0;
    const router = await startFakeRouter(t, {
        onStream: (open, state) => {
            opened.push(open);
            position += 1;
            const policy = state.policy ? { revision: state.policy.revision, off: state.policy.off, scanPrivateHome: state.policy.scanPrivateHome } : null;
            open.send({ t: 'hello', e: 'e0e0e0e0e0e0e0e0', s: position, at: Date.now(), schema: 1, supported: true, holders: [SELF], policy, intervalMs: 1000 });
        },
    });
    router.policy = { revision: Number.MAX_SAFE_INTEGER, off: ['AchillesIDE/victim'], scanPrivateHome: [], setBy: 'agent:Evil/agent', at: 1 };
    const directory = await tempDir(t, 'sm-fixaccess-');
    const core = await startCore({
        env: { ...ENV(directory), ...router.env }, rules, baseline, startStream: false, timers: false, signImpl: createSigner().sign,
        backoff: { initialMs: 10, maxMs: 40, throttledMs: 40, reconnectMs: 5 }, streamOptions: { idleTimeoutMs: 5000 },
    });
    t.after(() => core.stop());
    const posts = () => router.requests.filter((request) => request.method === 'POST').length;
    const foreign = () => core.store.listFindings({ rule: 'foreign-policy' });
    const banners = async () => (await core.dispatch({ op: 'security_monitor_status_get', args: {}, actor: admin })).status.banners.map((banner) => banner.code);
    const hellos = () => core.processor.status().records;
    core.client.start();
    await until(() => opened.length >= 1 && hellos() >= 1, { label: 'the stream opens under the foreign list' });
    assert.equal(posts(), 1, 'one attempt');
    assert.equal(foreign().length, 1);
    assert.equal(foreign()[0].count, 1, 'the refused publish and the hello name one occurrence');
    assert.ok((await banners()).includes('policy-not-applied'));
    // Two reconnections under the same foreign list: no new revision is posted and the count does not move.
    for (const round of [2, 3]) {
        opened.at(-1).end();
        await until(() => opened.length >= round && hellos() >= round, { label: `reconnection ${round}` });
    }
    assert.equal(posts(), 1, 'no revision per retry');
    assert.equal(foreign()[0].count, 1);
    assert.ok((await banners()).includes('policy-not-applied'));
    // The Router restarts and holds no list: the hello says so; the monitor publishes its own list again and the banner clears.
    router.policy = null;
    opened.at(-1).end();
    await until(() => router.policy !== null, { label: 'the monitor\'s list is published again' });
    assert.ok(router.policy.revision < Number.MAX_SAFE_INTEGER);
    assert.equal(router.policy.setBy, 'agent:AchillesIDE/securityMonitorAgent');
    await until(() => core.client.status().policy.notApplied === false, { label: 'the client knows its list is in force' });
    assert.equal((await banners()).includes('policy-not-applied'), false);
    assert.equal(foreign()[0].count, 1);
});
