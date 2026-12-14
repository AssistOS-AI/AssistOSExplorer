import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

import { actorForIpc } from '../lib/admin.mjs';
import { IPC_ADMIN_SECRET_ENV, IPC_INTERNAL_SECRET_ENV, IPC_SECRET_ENV, IPC_SOCKET_ENV, callIpc } from '../lib/ipc.mjs';
import { CHILDREN } from '../server/children.mjs';
import { createSupervisor, makeRuntime } from '../server/supervisor.mjs';
import { grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { pathToFileURL } from 'node:url';
import { until } from './fakeRouter.mjs';

function fakeSpawn() {
    const started = [];
    const impl = (command, args, options) => {
        const child = new EventEmitter();
        child.killed = [];
        child.kill = (signal) => { child.killed.push(signal); queueMicrotask(() => child.emit('close', null, signal)); return true; };
        started.push({ command, args, options, child });
        return child;
    };
    return { impl, started };
}

// A5 (review fix batch 1) replaced the single secret shared by every process with two: the tests below that asserted one
// secret everywhere now assert which process gets which secret.
// E-mail alerts are deferred (owner decision 2026-12-11): the notifier is no longer a child.
test('the children are the core and the scanner; each has its script and its side of the socket', () => {
    assert.deepEqual(CHILDREN.map((child) => child.name), ['core', 'scanner']);
    assert.deepEqual(CHILDREN.map((child) => child.ipc), ['core', 'internal']);
    assert.ok(CHILDREN.every((child) => /^[a-z]+\.mjs$/.test(child.script) && fs.existsSync(new URL(`../server/${child.script}`, import.meta.url))));
});

test('the runtime directory is owner-only and short, and the two secrets are distinct and new every time', async (t) => {
    const base = await tempDir(t);
    const first = makeRuntime({ base });
    const second = makeRuntime({ base });
    assert.equal(fs.statSync(first.directory).mode & 0o777, 0o700);
    assert.ok(first.socket.length < 100, 'a Unix socket path must stay short');
    for (const name of ['adminSecret', 'internalSecret']) {
        assert.notEqual(first[name], second[name]);
        assert.match(first[name], /^[0-9a-f]{64}$/);
    }
    assert.notEqual(first.adminSecret, first.internalSecret);
});

// The secrets each process gets: the core both (in their own variables), an internal child and the AgentServer one each.
function assertSide(env, runtime, side) {
    assert.equal(env[IPC_SOCKET_ENV], runtime.socket);
    if (side === 'core') {
        assert.deepEqual([env[IPC_ADMIN_SECRET_ENV], env[IPC_INTERNAL_SECRET_ENV], env[IPC_SECRET_ENV]], [runtime.adminSecret, runtime.internalSecret, undefined]);
    } else {
        assert.equal(env[IPC_SECRET_ENV], side === 'admin' ? runtime.adminSecret : runtime.internalSecret, side);
        assert.deepEqual([env[IPC_ADMIN_SECRET_ENV], env[IPC_INTERNAL_SECRET_ENV]], [undefined, undefined]);
    }
}

test('every child and the AgentServer get the socket and the secrets of their side; a child that stops is restarted with a growing delay; the AgentServer ends the run', async (t) => {
    const base = await tempDir(t);
    const spawned = fakeSpawn();
    const logs = [];
    const supervisor = createSupervisor({
        spawnImpl: spawned.impl, env: { KEEP: '1' }, runtime: makeRuntime({ base }), log: (line) => logs.push(line),
        children: [{ name: 'core', script: 'core.mjs' }, { name: 'other', script: 'other.mjs' }], delays: { initialMs: 10, maxMs: 40, stableMs: 10_000 },
    });
    const finished = supervisor.run();
    assert.equal(spawned.started.length, 3);
    for (const [index, side] of ['core', 'internal', 'admin'].entries()) {
        assertSide(spawned.started[index].options.env, supervisor.runtime, side);
        assert.equal(spawned.started[index].options.env.KEEP, '1');
    }
    assert.deepEqual(spawned.started.map((entry) => entry.args.at(-1).split('/').at(-1)), ['core.mjs', 'other.mjs', '/Agent/server/AgentServer.sh'].map((name) => name.split('/').at(-1)));
    // The core stops three times: restarted each time, the delay doubling up to its bound.
    for (let round = 0; round < 3; round += 1) {
        const count = spawned.started.length;
        spawned.started.filter((entry) => entry.args.at(-1).endsWith('core.mjs')).at(-1).child.emit('close', 1, null);
        await until(() => spawned.started.length === count + 1, { label: `restart ${round}` });
    }
    assert.deepEqual(logs.map((line) => /in (\d+) ms/.exec(line)[1]), ['10', '20', '40']);
    // The AgentServer ends: the children are stopped and the run returns its code.
    spawned.started[2].child.emit('close', 3, null);
    assert.equal(await finished, 3);
    const alive = spawned.started.filter((entry) => entry.args.at(-1).endsWith('.mjs')).at(-1);
    assert.deepEqual(alive.child.killed, ['SIGTERM']);
    supervisor.cleanup();
    assert.equal(fs.existsSync(supervisor.runtime.directory), false);
});

test('with the real core as its child, the supervisor keeps one socket and its secrets across a restart of the core; the internal secret reaches no tool', async (t) => {
    const base = await tempDir(t);
    const data = await tempDir(t);
    const children = [];
    const spawnImpl = (command, args, options) => { const child = spawn(command, args, { ...options, stdio: 'ignore' }); children.push({ args, child }); return child; };
    const supervisor = createSupervisor({
        spawnImpl, runtime: makeRuntime({ base }), log: () => {},
        env: { ...process.env, SECURITY_MONITOR_DATA_ROOT: data, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent', PLOINKY_INTERNAL_ROUTER_URL: '' },
        agentServer: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'] },
        delays: { initialMs: 50, maxMs: 200, stableMs: 10_000 },
    });
    t.after(() => { supervisor.stopAll('SIGKILL'); supervisor.cleanup(); });
    const finished = supervisor.run();
    const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
    const actor = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] } })));
    const ask = () => callIpc(supervisor.runtime.socket, { id: 1, op: 'security_monitor_status_get', args: {}, actor }, { secret: supervisor.runtime.adminSecret, timeoutMs: 2000 });
    await until(() => fs.existsSync(supervisor.runtime.socket), { timeoutMs: 8000, label: 'the core socket' });
    const first = await ask();
    assert.equal(first.ok, true);
    assert.equal(first.result.status.stream.connected, false);
    assert.equal((await callIpc(supervisor.runtime.socket, { id: 2, op: 'security_monitor_status_get', args: {}, actor }, { secret: 'wrong' })).error.code, 'access_denied');
    assert.equal((await callIpc(supervisor.runtime.socket, { id: 3, op: 'security_monitor_status_get', args: {}, actor }, { secret: supervisor.runtime.internalSecret })).error.code, 'access_denied');
    // Kill the core: the supervisor starts a new one, on the same socket, with the same secret, and the data stays.
    const core = children.find((entry) => entry.args.at(-1).endsWith('core.mjs')).child;
    core.kill('SIGKILL');
    await until(() => children.filter((entry) => entry.args.at(-1).endsWith('core.mjs')).length === 2, { timeoutMs: 8000, label: 'the restart' });
    let second = null;
    await until(() => { ask().then((value) => { second = value; }, () => {}); return second?.ok === true; }, { timeoutMs: 8000, label: 'the second core' });
    assert.equal(second.ok, true);
    supervisor.stopAll();
    await finished.catch(() => {});
});

test('the real list of children is started, each with the socket and the secrets of its side', async (t) => {
    const base = await tempDir(t);
    const spawned = fakeSpawn();
    const supervisor = createSupervisor({ spawnImpl: spawned.impl, env: {}, runtime: makeRuntime({ base }), log: () => {} });
    void supervisor.run();
    t.after(() => { supervisor.stopAll(); supervisor.cleanup(); });
    const scripts = spawned.started.map((entry) => entry.args.at(-1).split('/').at(-1));
    assert.deepEqual(scripts, ['core.mjs', 'scanner.mjs', 'AgentServer.sh']);
    for (const [index, side] of ['core', 'internal', 'admin'].entries()) assertSide(spawned.started[index].options.env, supervisor.runtime, side);
});
