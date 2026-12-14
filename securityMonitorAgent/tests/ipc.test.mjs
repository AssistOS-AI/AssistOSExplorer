import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';

import { MonitorError } from '../lib/errors.mjs';
import { IPC_SECRET_ENV, IPC_SOCKET_ENV, callIpc, createIpcClient, startIpcServer } from '../lib/ipc.mjs';
import { tempDir } from './helpers.mjs';

async function server(t, dispatch) {
    const directory = await tempDir(t);
    const socket = path.join(directory, 'run', 'c.sock');
    const ipc = await startIpcServer({ path: socket, secret: 's3cret', dispatch });
    t.after(() => ipc.close());
    return { socket, ipc };
}

test('a request goes to the core with its operation, arguments and actor, and the answer comes back', async (t) => {
    const seen = [];
    const { socket } = await server(t, async (request) => { seen.push(request); return { echoed: request.args, who: request.actor }; });
    const client = createIpcClient({ socketPath: socket, secret: 's3cret', actor: { kind: 'internal', name: 'notifier' } });
    const result = await client.call('notify_findings_new', { since: 4 });
    assert.deepEqual(result, { echoed: { since: 4 }, who: { kind: 'internal', name: 'notifier' } });
    assert.equal(seen[0].op, 'notify_findings_new');
    assert.match(String(seen[0].id), /^\d+-1$/);
    const raw = await callIpc(socket, { id: 'x1', op: 'any', args: {}, actor: null }, { secret: 's3cret' });
    assert.deepEqual(raw, { id: 'x1', ok: true, result: { echoed: {}, who: null } });
});

test('the runtime directory is owner-only and the socket is removed when the server closes', async (t) => {
    const directory = await tempDir(t);
    const socket = path.join(directory, 'run', 'c.sock');
    const ipc = await startIpcServer({ path: socket, secret: 's', dispatch: async () => ({}) });
    assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(socket), true);
    await ipc.close();
    assert.equal(fs.existsSync(socket), false);
});

test('a wrong or missing secret is refused and nothing is dispatched', async (t) => {
    let dispatched = 0;
    const { socket } = await server(t, async () => { dispatched += 1; return {}; });
    const wrong = await callIpc(socket, { id: 1, op: 'x', args: {} }, { secret: 'nope' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error.code, 'access_denied');
    const missing = await callIpc(socket, { id: 2, op: 'x', args: {} }, { secret: undefined });
    assert.equal(missing.error.code, 'access_denied');
    assert.equal(dispatched, 0);
});

test('errors cross the socket as a code and a message; an unexpected error shows nothing of its text', async (t) => {
    const { socket } = await server(t, async (request) => {
        if (request.op === 'known') throw new MonitorError('not_found', 'The finding does not exist.');
        throw new Error('database password is hunter2');
    });
    const client = createIpcClient({ socketPath: socket, secret: 's3cret' });
    await assert.rejects(client.call('known'), (error) => error.code === 'not_found' && /does not exist/.test(error.message));
    await assert.rejects(client.call('other'), (error) => error.code === 'internal_error' && !/hunter2/.test(error.message));
});

test('a request that is not JSON, names no operation, or is too large is not dispatched', async (t) => {
    let dispatched = 0;
    const directory = await tempDir(t);
    const socket = path.join(directory, 'c.sock');
    const ipc = await startIpcServer({ path: socket, secret: 's3cret', dispatch: async () => { dispatched += 1; return {}; }, maxRequestBytes: 2048 });
    t.after(() => ipc.close());
    const raw = (payload) => new Promise((resolve) => {
        const connection = net.createConnection(socket);
        let body = '';
        connection.setEncoding('utf8');
        connection.on('data', (chunk) => { body += chunk; });
        connection.on('close', () => resolve(body));
        connection.on('error', () => resolve(body));
        connection.write(payload);
    });
    assert.equal(JSON.parse(await raw('not json\n')).error.code, 'bad_request');
    assert.equal(JSON.parse(await raw(`${JSON.stringify({ secret: 's3cret', args: {} })}\n`)).error.code, 'bad_request');
    assert.equal(await raw(`${'x'.repeat(5000)}\n`), '', 'an oversized request is dropped');
    assert.equal(dispatched, 0);
});

test('the client reads the socket and secret from the environment the supervisor sets, and fails clearly without them', async (t) => {
    const { socket } = await server(t, async () => ({ ok: 1 }));
    const client = createIpcClient({ env: { [IPC_SOCKET_ENV]: socket, [IPC_SECRET_ENV]: 's3cret' } });
    assert.deepEqual(await client.call('x'), { ok: 1 });
    assert.throws(() => createIpcClient({ env: {} }), (error) => error.code === 'core_unavailable');
    await assert.rejects(createIpcClient({ socketPath: `${socket}.none`, secret: 'x' }).call('x'), (error) => error.code === 'core_unavailable');
});

test('closing the server waits for a request that is being answered', async (t) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const directory = await tempDir(t);
    const socket = path.join(directory, 'c.sock');
    const ipc = await startIpcServer({ path: socket, secret: 's', dispatch: async () => { entered(); await gate; return { done: true }; } });
    const pending = callIpc(socket, { id: 1, op: 'slow', args: {} }, { secret: 's' });
    await started;
    let closed = false;
    const closing = ipc.close().then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, false, 'close waits for the admitted request');
    release();
    assert.deepEqual((await pending).result, { done: true });
    await closing;
    assert.equal(closed, true);
});
