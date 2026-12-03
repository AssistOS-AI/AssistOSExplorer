import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function fixture(t) {
    const calls = [];
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'roboteam-draft-'));
    t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
    const robot = { id: 'research-robot', name: 'Research', codingAgents: ['codex'] };
    const runtimeManager = { workspaceRoot, startTask: (_robot, type, request) => {
        calls.push({ type, request }); return { taskId: 'task-test', state: 'queued' };
    } };
    const server = createRoboTeamServer({ internalToken: 'test-token', runtimeManager,
        robotStore: { get: async id => id === robot.id ? robot : null },
        skillsets: { start: async (robot, _body, start) => start(robot, { policyId: 'test-policy' }) },
        robotModels: { list: async (_robot, agent) => {
            if (agent === 'claude') throw Object.assign(new Error('Claude is not logged in on this robot.'),
                { code: 'CODING_AGENT_NOT_LOGGED_IN', statusCode: 409 });
            return { models: [{ id: 'test-model', efforts: ['high'] }] };
        } },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { calls, workspaceRoot, base: `http://127.0.0.1:${server.address().port}`, headers: { 'content-type': 'application/json',
        'x-roboteam-internal-token': 'test-token', 'x-roboteam-listing-origin': 'agent' } };
}

test('simple task carries system instructions and effort without changing robot defaults', async t => {
    const { calls, workspaceRoot, base, headers } = await fixture(t);
    const body = { operation: 'start-simple-task', robotId: 'research-robot', task: 'Draft a grant',
        ca: 'codex', model: 'test-model', effort: 'high', systemPrompt: 'Return draft JSON only.' };
    const post = input => fetch(base + '/api/control', { method: 'POST', headers, body: JSON.stringify(input) });
    assert.equal((await post(body)).status, 202);
    assert.equal(calls[0].request.cwd, path.join(workspaceRoot, 'achilles-cli'));
    assert.ok((await stat(calls[0].request.cwd)).isDirectory());
    assert.equal(calls[0].request.effort, 'high');
    assert.equal(calls[0].request.systemPrompt, body.systemPrompt);
    assert.equal(calls[0].request.model, body.model);
    assert.equal(calls[0].request.ca, body.ca);
    assert.equal((await post({ ...body, effort: 'bad effort' })).status, 400);
    assert.equal((await post({ ...body, systemPrompt: {} })).status, 400);
    assert.equal(calls.length, 1);
});

test('internal agent discovery receives catalogs and login failures, never settings access', async t => {
    const { base, headers } = await fixture(t);
    const url = base + '/api/robots/research-robot';
    const response = await fetch(url + '/models?agent=codex', { headers });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).models, [{ id: 'test-model', efforts: ['high'] }]);
    const denied = await fetch(url + '/models?agent=claude', { headers });
    assert.equal(denied.status, 409);
    assert.match((await denied.json()).error, /not logged in/);
    assert.equal((await fetch(url + '/coding-agents', { headers })).status, 403);
    assert.equal((await fetch(url + '/models?agent=codex', { headers: { ...headers, 'x-roboteam-user-id': 'member' } })).status, 403);
    assert.equal((await fetch(url + '/models?agent=codex', { headers: { 'x-roboteam-listing-origin': 'agent' } })).status, 401);
});
