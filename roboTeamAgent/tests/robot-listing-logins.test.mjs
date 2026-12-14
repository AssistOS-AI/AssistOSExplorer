import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { RobotStore } from '../server/robot-store.mjs';

// The listing of a caller that is not a verified administrator never asks RoboWork for logins and never carries them,
// whatever RoboWork would have answered. An agent acting on its own behalf is such a caller.
test('a robot listing for a non-administrator asks for no logins and reports none', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-listing-logins-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const robotStore = new RobotStore({ dataDir: path.join(root, 'private'), roboWork: { call: async () => ({}) } });
    await robotStore.initialize();
    const robot = await robotStore.create({ name: 'Listed Robot' });
    const calls = [];
    const roboWork = { call: async (tool, input) => {
        calls.push({ tool, input });
        return { robots: [{ id: robot.id, activeAgent: 'opencode', logins: { codex: true, opencode: true, pi: true, claude: true } }] };
    } };
    const runtimeManager = { workspaceRoot: root, roboWork, status: () => ({ state: 'stopped' }), activePort: () => null, hasUnfinishedTasks: () => false };
    const server = createRoboTeamServer({ robotStore, runtimeManager, internalToken: 'listing-token', publicBasePath: '/rt/', mcpPort: 65534 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/robots`,
        { headers: { 'x-roboteam-internal-token': 'listing-token', 'x-roboteam-listing-origin': 'agent' } });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.canAdmin, false);
    assert.deepEqual(calls, [{ tool: 'robot_status', input: { robotIds: [robot.id], includeLogins: false } }]);
    assert.equal(body.robots[0].codingAgent, 'opencode');
    assert.equal('codingAgentLogins' in body.robots[0], false);
    assert.equal(JSON.stringify(body).includes('"logins"'), false);
});

test('paged listing hydrates and checks only ten robots at a time, retaining the complete legacy listing', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-listing-batches-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const store = new RobotStore({ dataDir: path.join(root, 'private'), roboWork: { call: async () => ({}) } });
    await store.initialize();
    for (let index = 0; index < 23; index++) await store.create({ name: `Robot ${index}` });
    const ordered = await store.list(), hydration = [], calls = [];
    store.hydrate = async robots => { hydration.push(robots.map(robot => robot.id)); return robots; };
    const roboWork = { call: async (tool, input) => {
        calls.push({ tool, input });
        return { robots: input.robotIds.map(id => ({ id, activeAgent: 'opencode', logins: { codex: true } })) };
    } };
    const runtimeManager = { workspaceRoot: root, roboWork, status: () => ({ state: 'stopped' }), activePort: () => null };
    const server = createRoboTeamServer({ robotStore: store, runtimeManager, skillsets: {}, internalToken: 'batch-token', publicBasePath: '/rt/' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/robots`;
    const headers = { 'x-roboteam-internal-token': 'batch-token', 'x-roboteam-listing-origin': 'agent' };
    const received = [];
    for (const [offset, count, nextOffset] of [[0, 10, 10], [10, 10, 20], [20, 3, null]]) {
        const response = await fetch(`${base}?limit=10&offset=${offset}`, { headers });
        assert.equal(response.status, 200);
        const page = await response.json();
        assert.equal(page.total, 23); assert.equal(page.nextOffset, nextOffset);
        assert.equal(page.robots.length, count);
        const ids = ordered.slice(offset, offset + count).map(robot => robot.id);
        assert.deepEqual(hydration.at(-1), ids);
        assert.deepEqual(calls.at(-1), { tool: 'robot_status', input: { robotIds: ids, includeLogins: false } });
        assert.ok(page.robots.every(robot => !('codingAgentLogins' in robot)));
        received.push(...page.robots.map(robot => robot.id));
    }
    assert.deepEqual(received, ordered.map(robot => robot.id));
    const empty = await (await fetch(`${base}?limit=10&offset=30`, { headers })).json();
    assert.deepEqual(empty.robots, []); assert.equal(empty.nextOffset, null); assert.equal(calls.length, 3);
    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=1.5', 'offset=oops']) {
        assert.equal((await fetch(`${base}?${query}`, { headers })).status, 400);
    }
    const legacy = await (await fetch(base, { headers })).json();
    assert.equal(legacy.robots.length, 23);
    assert.equal('nextOffset' in legacy, false);
});
