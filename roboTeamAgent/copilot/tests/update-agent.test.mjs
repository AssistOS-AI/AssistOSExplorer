import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPloinkyTaskContext } from '../src/lib/ploinky/ploinkyTaskContext.mjs';

const request = { id: randomUUID(), path: '/update-agent', body: { repo: 'repo', agent: 'agent',
    ownerPrincipal: 'user:forged', workingDir: '/forged', runId: 'forged', robotId: 'forged', preview: true } };

test('a signed-in user’s robot applies directly and repeated callback deliveries never repeat a POST', async () => {
    const sent = [], claimed = new Set();
    const options = {
        context: { workingDir: '/workspace/project', ownerPrincipal: 'user:regular' }, robotId: 'robot-a',
        env: { PLOINKY_AGENT_SECRET: 'private-sentinel' },
        claimAgentUpdate: async id => !claimed.has(id) && Boolean(claimed.add(id)),
        updateAgent: async value => { sent.push(value); return { ok: false, exit: 5, codeActivated: true, metadata: 'staged' }; },
    };
    const relay = await createPloinkyTaskContext(options);
    const result = await relay.dispatch(request);
    assert.deepEqual(result, { ok: false, exit: 5, codeActivated: true, metadata: 'staged' });
    assert.deepEqual(sent, [{ repo: 'repo', agent: 'agent' }]);
    assert.equal(JSON.stringify(relay.context).includes('private-sentinel'), false);
    const reattached = await createPloinkyTaskContext(options);
    assert.deepEqual(await reattached.dispatch(request), { ok: false, error: 'update_already_dispatched' });
    assert.equal(sent.length, 1);
});

test('only a valid, user-owned robot update reaches the Router and gets its disabled response', async () => {
    const context = { workingDir: '/workspace/project', ownerPrincipal: 'user:regular' };
    const defaults = { context, env: {}, robotId: 'robot-a',
        claimAgentUpdate: async () => assert.fail('invalid callback claimed'),
        updateAgent: async () => assert.fail('invalid callback reached Router') };
    for (const relay of [await createPloinkyTaskContext({ ...defaults, context: { workingDir: context.workingDir } }),
        await createPloinkyTaskContext({ ...defaults, robotId: null })]) {
        await assert.rejects(relay.dispatch(request), { statusCode: 403 });
    }
    const relay = await createPloinkyTaskContext(defaults);
    for (const malformed of [{ ...request, id: 'forged' }, { ...request, body: { repo: '../other', agent: 'agent' } }]) {
        await assert.rejects(relay.dispatch(malformed), { statusCode: 403 });
    }

    const disabled = { ok: false, error: 'agent_updates_disabled' };
    const authorized = await createPloinkyTaskContext({ ...defaults, claimAgentUpdate: async () => true,
        updateAgent: async () => disabled });
    assert.deepEqual(await authorized.dispatch(request), disabled);
});

test('the controller claim stays bound to the same run across observers', async () => {
    const { claimAgentUpdateCallback } = await import('../../server/agent-updates.mjs');
    const runId = randomUUID();
    let stored = { remoteRun: { runId } };
    const sessionStore = { async updateSession(_sessionId, change) {
        const next = structuredClone(stored);
        change(next);
        stored = next;
    } };
    assert.equal(await claimAgentUpdateCallback(sessionStore, 'session', 'foreign-run', request.id), false);
    assert.equal(await claimAgentUpdateCallback(sessionStore, 'session', runId, request.id), true);
    assert.equal(await claimAgentUpdateCallback(sessionStore, 'session', runId, request.id), false);
    assert.deepEqual(stored.remoteRun.agentUpdateCallbacks, [request.id]);
});

test('the controller sends exactly one signed Router POST and preserves operation results on non-2xx responses', async t => {
    const { agentUpdatesEnabled, applyAgentUpdate } = await import('../../server/agent-updates.mjs');
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-update-router-'));
    t.after(() => fs.rm(runtime, { recursive: true, force: true }));
    await fs.mkdir(path.join(runtime, 'client'));
    await fs.mkdir(path.join(runtime, 'lib'));
    await fs.writeFile(path.join(runtime, 'client/generatedRouterDescriptor.mjs'), `
        export const loadVerifiedGeneratedRouterDescriptor = ({ env }) => {
            if (!env.PLOINKY_ROUTER_DESCRIPTOR_FILE) throw new Error('descriptor missing');
            return { physicalOrigin: 'http://127.0.0.1:12345', requestAuthority: 'router.example' };
        };
        export const resolveGeneratedRouterOperation = (descriptor, route) => new URL(route, descriptor.physicalOrigin);
    `);
    await fs.writeFile(path.join(runtime, 'lib/agentAssertion.mjs'), `
        export function signAgentHttpAssertion({ method, path, tool, body, targetAgent, env }) {
            if (path !== '/api/marketplace/agent-updates'
                || tool !== (method === 'POST' ? 'agent-updates.update' : 'marketplace.read')
                || targetAgent !== 'ploinky-router' || !env.PLOINKY_AGENT_SECRET) throw new Error('expected a signed update');
            return method === 'GET' ? 'signed-get' : body.toString('base64url');
        }
    `);
    const sent = [];
    const results = [
        [200, { ok: true, exit: 0 }],
        [409, { ok: false, exit: 3, outcome: 'rolled-back' }],
        [500, { ok: false, exit: 4, recoveryId: 'recover-one' }],
        [500, { ok: false, exit: 5, codeActivated: true, metadata: 'staged' }],
        [409, { error: 'operation_reserved', reservationId: 'another-update' }],
        [409, { error: 'agent_updates_disabled' }],
        [403, { error: 'forbidden' }],
    ];
    const discovery = [
        [200, { enabled: true }], [200, { enabled: false }],
        [409, { error: 'agent_updates_disabled' }], [403, { error: 'agent_action_forbidden' }],
    ];
    t.mock.method(http, 'request', (url, options, receive) => Object.assign(new EventEmitter(), {
        end(body) {
            const [statusCode, result] = options.method === 'POST' ? results[sent.length] : discovery.shift();
            if (options.method === 'POST') {
                sent.push({ url: url.href, options, signed: Buffer.from(options.headers.authorization.slice(7), 'base64url'), body });
            } else {
                assert.equal(options.method, 'GET');
                assert.equal(body, undefined);
                assert.equal(options.headers.authorization, 'Bearer signed-get');
            }
            void receive({ statusCode, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(result)); } });
        },
    }));
    const env = { PLOINKY_AGENT_LIB_DIR: runtime, PLOINKY_AGENT_SECRET: 'mock-secret', PLOINKY_ROUTER_DESCRIPTOR_FILE: 'fixture' };
    for (const expected of [true, false, false, false]) assert.equal(await agentUpdatesEnabled(env), expected);
    assert.deepEqual(discovery, []);
    for (const [, expected] of results) assert.deepEqual(await applyAgentUpdate({ repo: 'repo', agent: 'agent' }, { env }), expected);
    assert.equal(sent.length, results.length);
    for (const { url, options, signed, body } of sent) {
        assert.equal(url, 'http://127.0.0.1:12345/api/marketplace/agent-updates');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.host, 'router.example');
        assert.match(options.headers.authorization, /^Bearer /u);
        assert.deepEqual(signed, body);
        assert.deepEqual(JSON.parse(body), { action: 'update_agent', repo: 'repo', agent: 'agent', preview: false });
    }
});

test('the bundled skill sends only its run capability and exact target over the callback', async t => {
    const { applyUpdate } = await import('../src/skills/update-agent/scripts/ploinkyInvocation.mjs');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-update-script-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await fs.writeFile(path.join(directory, 'context.json'), JSON.stringify({ token: 'current-run-capability' }));
    const result = { ok: false, exit: 4, warnings: ['Metadata requires recovery'], recoveryId: 'one' };
    const sent = [];
    t.mock.method(http, 'request', (options, receive) => Object.assign(new EventEmitter(), {
        end(body) {
            sent.push({ options, body: JSON.parse(body) });
            void receive({ statusCode: 200, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(result)); } });
        },
    }));
    assert.deepEqual(await applyUpdate({ repo: 'repo', agent: 'agent' }, directory), result);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.path, '/update-agent');
    assert.equal(sent[0].options.method, 'POST');
    assert.equal(sent[0].options.socketPath, path.join(directory, 'request.sock'));
    assert.deepEqual(sent[0].options.headers, { 'content-type': 'application/json', 'x-task-capability': 'current-run-capability' });
    assert.deepEqual(sent[0].body, { repo: 'repo', agent: 'agent' });
});
