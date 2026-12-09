import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RuntimeManager } from '../server/runtime-manager.mjs';
import { ROBOTEAM_FEATURES } from '../server/features.mjs';

test('the feature list is a sorted, duplicate-free constant that names the pin, the run state and stop by task id', () => {
    assert.deepEqual([...ROBOTEAM_FEATURES], ['pinRobot', 'runActive', 'stopByTaskId']);
    assert.deepEqual([...ROBOTEAM_FEATURES], [...new Set(ROBOTEAM_FEATURES)].sort());
    assert.equal(Object.isFrozen(ROBOTEAM_FEATURES), true);
});

test('the robot listing an agent reads carries features beside its existing fields', async t => {
    // Loaded here so the constant's own test runs where the HTTP server's ALA transcript reader cannot load.
    const { createRoboTeamServer } = await import('../server/http-server.mjs');
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-features-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const robot = { id: 'features-a1b2c3', name: 'Features', codingAgents: ['opencode'] };
    const runtimeManager = new RuntimeManager({ dataDir: path.join(root, 'data'), workspaceRoot: root,
        roboWork: { call: async tool => (tool === 'run_list' ? [] : tool === 'robot_status' ? { robots: [] } : {}) } });
    const server = createRoboTeamServer({ robotStore: { list: async () => [robot], get: async id => (id === robot.id ? robot : null) },
        runtimeManager, skillsets: {}, internalToken: 'test-token', publicBasePath: '/rt/', mcpPort: 65534 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/robots`, {
        headers: { 'x-roboteam-internal-token': 'test-token', 'x-roboteam-listing-origin': 'agent' } });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(Object.keys(body).sort(), ['canAdmin', 'features', 'ok', 'robots']);
    assert.deepEqual(body.features, ['pinRobot', 'runActive', 'stopByTaskId']);
    assert.equal(body.robots[0].id, robot.id);
});
