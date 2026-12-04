import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RobotStore } from '../server/robot-store.mjs';
import { recordRobotAlaFailure, safeFailureMessage } from '../server/robot-ala-failures.mjs';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { signedHeaders, signedPrincipal } from './helpers/router-signed.mjs';

const failure = { source: 'ala', agent: 'codex', category: 'credits' };
const flowId = 'flow_' + 'a'.repeat(24);
async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'robot-history-'));
    const options = { dataDir: path.join(root, 'private'), roboWork: { call: async () => ({}) } };
    const store = new RobotStore(options);
    const robot = await store.create({ name: 'Worker' });
    t.after(async () => { store.executionHistory.close(); await fs.rm(root, { recursive: true, force: true }); });
    return { root, store, robot, options };
}

test('all executions persist, with deduplicated errors, replacement and per-user viewed state', async t => {
    const { store, robot, options } = await fixture(t);
    const history = store.executionHistory;
    const incident = { robotId: robot.id, taskId: 'failed-task', failure, error: 'insufficient funds',
        workflow: { id: flowId, name: 'Publish report', phaseName: 'Write', instanceId: 'phase-one' } };
    history.record({ robotId: robot.id, taskId: 'successful-task', state: 'completed', workflow: incident.workflow });
    await recordRobotAlaFailure(store, incident);
    await recordRobotAlaFailure(store, { ...incident, replacement: { robotId: 'worker-two', robotName: 'Second worker', taskId: 'new-task' } });
    await recordRobotAlaFailure(store, incident);
    let result = history.list(robot.id, 'user:alice');
    assert.equal(result.total, 2);
    assert.equal(result.unseenCount, 1);
    assert.equal(result.entries[0].message, 'insufficient funds');
    assert.equal(result.entries[0].replacement.robotName, 'Second worker');
    assert.equal(result.entries[0].replacementStatus, 'replaced');
    assert.equal(result.entries[1].state, 'completed');
    history.markSeen(robot.id, 'user:alice', ['failed-task']);
    assert.equal(history.list(robot.id, 'user:alice').entries[0].unseen, false);
    assert.equal(history.summary(robot.id, 'user:bob').unseenCount, 1);
    history.close();
    const reopened = new RobotStore(options);
    t.after(() => reopened.executionHistory.close());
    assert.equal(reopened.executionHistory.summary(robot.id, 'user:alice').unseenCount, 0);
    assert.equal(reopened.executionHistory.summary(robot.id, 'user:bob').unseenCount, 1);
    await recordRobotAlaFailure(reopened, { ...incident, taskId: 'next-error' });
    assert.equal(reopened.executionHistory.summary(robot.id, 'user:alice').unseenCount, 1);
    await recordRobotAlaFailure(reopened, { ...incident, taskId: 'ordinary-error', failure: null });
    assert.equal(reopened.executionHistory.summary(robot.id, 'user:alice').total, 3);
});

test('pagination retains all history and unseen count includes errors outside the current page', async t => {
    const { store, robot } = await fixture(t);
    const history = store.executionHistory;
    for (let index = 0; index < 112; index++) history.record({ robotId: robot.id, taskId: `task-${index}`, state: 'failed', failure, error: 'x'.repeat(4000) });
    let cursor = null, ids = [];
    do {
        const page = history.list(robot.id, 'user:alice', cursor);
        assert.equal(page.unseenCount, 112);
        assert.equal(page.entries.length, ids.length < 110 ? 10 : 2);
        assert.equal(page.entries[0].message.length, 2048);
        ids.push(...page.entries.map(entry => entry.taskId)); cursor = page.nextCursor;
    } while (cursor);
    assert.equal(new Set(ids).size, 112);
    assert.equal(ids[0], 'task-111');
    assert.equal(ids.at(-1), 'task-0');
    history.markSeen(robot.id, 'user:alice', ids.slice(0, 100));
    assert.equal(history.summary(robot.id, 'user:alice').unseenCount, 12);
    history.markSeen(robot.id, 'user:alice', ids.slice(100));
    assert.equal(history.summary(robot.id, 'user:alice').unseenCount, 0);
    assert.throws(() => history.list(robot.id, 'user:alice', '-1'), /cursor/);
    assert.throws(() => history.markSeen(robot.id, 'user:alice', []), /task IDs/);
});

test('workflow search filters before pagination, preserves global counts and treats input literally', async t => {
    const { store, robot } = await fixture(t);
    const history = store.executionHistory;
    for (let index = 0; index < 120; index++) history.record({ robotId: robot.id, taskId: `search-${index}`,
        state: 'failed', failure, workflow: { id: flowId, name: index % 2 ? 'Știri zilnice' : 'Other report' } });
    const first = history.list(robot.id, 'user:alice', null, 10, '  șTIRI  ');
    assert.equal(first.entries.length, 10);
    assert.equal(first.total, 120);
    assert.equal(first.unseenCount, 120);
    const matches = [...first.entries];
    let cursor = first.nextCursor;
    while (cursor) {
        const page = history.list(robot.id, 'user:alice', cursor, 10, 'știri');
        assert.equal(page.entries.length, 10);
        matches.push(...page.entries);
        cursor = page.nextCursor;
    }
    assert.equal(new Set(matches.map(entry => entry.taskId)).size, 60);
    assert.ok(matches.every(entry => entry.workflow.name === 'Știri zilnice'));
    for (const query of ['missing', '%', '_', "' OR 1=1 --"]) assert.equal(history.list(robot.id, 'user:alice', null, 50, query).entries.length, 0);
    assert.throws(() => history.list(robot.id, 'user:alice', null, 50, 'a'.repeat(201)), /search/);
});

test('saved workflow attempts rebuild history with replacement links without inventing lost error messages', async t => {
    const { store, robot } = await fixture(t);
    const flow = { id: flowId, workflowName: 'Report', createdAt: new Date().toISOString(), graph: { tasks: [{ id: 'step', name: 'Write' }] },
        instances: [{ id: 'phase', taskId: 'step', robotId: 'worker-two', robotName: 'Second worker', runtimeTaskId: 'new-task', state: 'completed',
            availabilityAttempts: [{ robotId: robot.id, robotName: robot.name, runtimeTaskId: 'old-task', failure }] }] };
    const history = store.executionHistory;
    history.syncFlow(flow);
    assert.match(history.list(robot.id, 'user:alice').entries[0].message, /original diagnostic was not retained/);
    assert.equal(history.list(robot.id, 'user:alice').entries[0].replacement.robotName, 'Second worker');
    assert.equal(history.list('worker-two', 'user:alice').entries[0].state, 'completed');
    history.markSeen(robot.id, 'user:alice', ['old-task']);
    history.syncFlow(flow);
    assert.equal(history.summary(robot.id, 'user:alice').unseenCount, 0);
    assert.equal(history.summary(robot.id, 'user:alice').total, 1);
});

test('diagnostics omit progress, terminal escapes and common credential values', () => {
    const message = safeFailureMessage('Assistant progress\nALA execution failed: HTTP 401\n\x1b[31mInvalid API key\x1b[0m\n'
        + 'Authorization: Bearer abcdef1234\napi_key="secret-value"\nhttps://user:pass@example.com?access_token=hidden\n'
        + 'sk-123456789012 ghp_123456789012 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature');
    assert.match(message, /HTTP 401/);
    for (const secret of ['Assistant progress', '\x1b', 'abcdef1234', 'secret-value', 'user:pass', 'hidden', 'sk-123456789012', 'ghp_123456789012', 'eyJhbGci']) assert.equal(message.includes(secret), false, secret);
});

test('HTTP history and receipts use the signed user and never expose diagnostic text in robot lists', async t => {
    const { root, store, robot } = await fixture(t);
    await recordRobotAlaFailure(store, { robotId: robot.id, taskId: 'failed-task', failure, error: 'Native failure sentinel', workflow: { id: flowId, name: 'Publish report' } });
    const runtimeManager = { workspaceRoot: root, status: () => ({ state: 'stopped' }), roboWork: { call: async () => ({ robots: [{ id: robot.id }] }) } };
    const server = createRoboTeamServer({ robotStore: store, runtimeManager, internalToken: 'test-token', publicBasePath: '/rt/', mcpPort: 65534 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const base = `http://127.0.0.1:${server.address().port}`, route = `/api/robots/${robot.id}/execution-history`;
    const alice = signedPrincipal({ id: 'alice', roles: ['user'] }), bob = signedPrincipal({ id: 'bob', roles: ['admin'] });
    for (const headers of [{}, { 'x-ploinky-auth-info': JSON.stringify({ user: bob }) }, { 'x-roboteam-internal-token': 'test-token', 'x-roboteam-user-id': 'bob', 'x-roboteam-user-roles': '["admin"]' }]) {
        assert.ok([401, 403].includes((await fetch(base + route, { headers })).status));
    }
    let response = await fetch(base + route, { headers: signedHeaders(alice, 'GET', route) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).entries[0].message, 'Native failure sentinel');
    for (const [query, count] of [['publish', 1], ['absent', 0]]) {
        const searchRoute = route + '?q=' + query;
        response = await fetch(base + searchRoute, { headers: signedHeaders(alice, 'GET', searchRoute) });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.entries.length, count);
        assert.equal(result.total, 1);
        assert.equal(result.unseenCount, 1);
    }
    const body = JSON.stringify({ taskIds: ['failed-task'], principal: 'user:bob' });
    response = await fetch(base + route + '/seen', { method: 'POST', headers: { ...signedHeaders(alice, 'POST', route + '/seen', body), 'content-type': 'application/json' }, body });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).unseenCount, 0);
    assert.equal(store.executionHistory.summary(robot.id, 'user:bob').unseenCount, 1);
    // A changed body invalidates the signed request; clients cannot acknowledge arbitrary errors with another proof.
    response = await fetch(base + route + '/seen', { method: 'POST', headers: signedHeaders(bob, 'POST', route + '/seen', body), body: '{}' });
    assert.equal(response.status, 401);
    for (const principal of [alice, bob]) {
        const list = await (await fetch(base + '/api/robots', { headers: signedHeaders(principal, 'GET', '/api/robots') })).json();
        assert.equal(list.robots[0].executionHistory.unseenCount, principal === alice ? 0 : 1);
        assert.equal(JSON.stringify(list).includes('Native failure sentinel'), false);
    }
    for (let index = 0; index < 14; index++) store.executionHistory.record({ robotId: robot.id, taskId: `http-${index}`, state: 'completed', workflow: { id: flowId, name: 'Recent workflow' } });
    response = await fetch(base + route, { headers: signedHeaders(alice, 'GET', route) });
    const firstPage = await response.json();
    assert.equal(firstPage.entries.length, 10);
    assert.equal(firstPage.total, 15);
    const nextRoute = route + '?cursor=' + firstPage.nextCursor;
    response = await fetch(base + nextRoute, { headers: signedHeaders(alice, 'GET', nextRoute) });
    const lastPage = await response.json();
    assert.equal(lastPage.entries.length, 5);
    assert.equal(lastPage.nextCursor, null);
    const searchRoute = route + '?q=publish';
    response = await fetch(base + searchRoute, { headers: signedHeaders(alice, 'GET', searchRoute) });
    assert.equal((await response.json()).entries[0].taskId, 'failed-task');

});
