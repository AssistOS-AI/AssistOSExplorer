import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRoboTeamServer } from '../server/http-server.mjs';
import { RuntimeManager } from '../server/runtime-manager.mjs';

const identityOf = async folder => { const stat = await fs.stat(folder, { bigint: true }); return `${stat.dev}:${stat.ino}`; };

// The control route with a real runtime manager whose task admission is recorded instead of run.
async function startFixture(t) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-control-http-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'work');
    await fs.mkdir(workspace);
    const robot = { id: 'control-a1b2c3', name: 'Control', codingAgents: ['opencode'] };
    const runtimeManager = new RuntimeManager({ dataDir: path.join(root, 'data'), workspaceRoot: root,
        roboWork: { call: async tool => (tool === 'run_list' ? [] : {}) } });
    const admitted = [];
    const stopped = [];
    runtimeManager.startTask = (_robot, type, request) => { admitted.push({ type, request }); return { taskId: 'admitted-task', state: 'queued' }; };
    runtimeManager.stopTask = (_robot, type, taskId) => { stopped.push({ type, taskId }); return { taskId: 'stop-operation', state: 'running' }; };
    const skillsets = { start: async (current, _body, enqueue) => enqueue(current, { policyId: 'b2e7c1d4-5f6a-4b8c-9d0e-1f2a3b4c5d6e' }) };
    const server = createRoboTeamServer({ robotStore: { get: async id => (id === robot.id ? robot : null) }, runtimeManager, skillsets,
        internalToken: 'test-token', publicBasePath: '/rt/', mcpPort: 65534 });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const control = async body => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/control`, { method: 'POST',
            headers: { 'content-type': 'application/json', 'x-roboteam-internal-token': 'test-token' },
            body: JSON.stringify({ robotId: robot.id, ...body }) });
        return { status: response.status, body: await response.json() };
    };
    return { root, workspace, admitted, stopped, control };
}

test('a start that names the wrong folder identity is refused before admission; one without it is unchanged', async t => {
    const f = await startFixture(t);
    const start = extra => f.control({ operation: 'start-simple-task', cwd: f.workspace, task: 'Work', ...extra });
    const recorded = await identityOf(f.workspace);

    const plain = await start({});
    assert.equal(plain.status, 202);
    assert.equal('expectedCwdIdentity' in f.admitted[0].request, false, 'a caller without the field is admitted as before');

    const matching = await start({ expectedCwdIdentity: recorded });
    assert.equal(matching.status, 202);
    assert.equal(f.admitted[1].request.expectedCwdIdentity, recorded, 'the identity is checked again when the task starts');

    await fs.rename(f.workspace, path.join(f.root, 'work.old'));
    await fs.mkdir(f.workspace);
    const swapped = await start({ expectedCwdIdentity: recorded });
    assert.equal(swapped.status, 409);
    assert.equal(swapped.body.code, 'CWD_IDENTITY_MISMATCH');
    for (const malformed of ['', 'folder', '12:', ' 1:2', 7, `0${recorded}`, recorded.replace(':', ':0')]) {
        const refused = await start({ expectedCwdIdentity: malformed });
        assert.equal(refused.status, 400, JSON.stringify(malformed));
        assert.equal(refused.body.code, 'INVALID_CWD_IDENTITY');
    }
    assert.equal(f.admitted.length, 2, 'no refused start was admitted');
    assert.equal(await fs.access(path.join(f.workspace, '.roboteam')).then(() => true, () => false), false);
});

test('pinRobot is recorded only when true; a non-boolean value is refused before admission', async t => {
    const f = await startFixture(t);
    const start = extra => f.control({ operation: 'start-simple-task', cwd: f.workspace, task: 'Work', ...extra });
    assert.equal((await start({})).status, 202);
    assert.equal((await start({ pinRobot: false })).status, 202);
    assert.equal((await start({ pinRobot: true })).status, 202);
    assert.equal('pinRobot' in f.admitted[0].request, false, 'a caller without the field is admitted as before');
    assert.equal('pinRobot' in f.admitted[1].request, false, 'false is not recorded');
    assert.equal(f.admitted[2].request.pinRobot, true);
    for (const malformed of ['true', 'yes', 1, 0, null, {}, []]) {
        const refused = await start({ pinRobot: malformed });
        assert.equal(refused.status, 400, JSON.stringify(malformed));
        assert.equal(refused.body.error, 'Invalid pinRobot');
    }
    assert.equal(f.admitted.length, 3, 'no refused start was admitted');
});

test('a stop names its task, and a stop without one is passed on as before', async t => {
    const f = await startFixture(t);
    const named = await f.control({ operation: 'stop-simple-task', taskId: '5b1f2c8e-3a4d-4e6f-9a0b-1c2d3e4f5a6b' });
    const unnamed = await f.control({ operation: 'stop-simple-task' });
    assert.equal(named.status, 202);
    assert.equal(unnamed.status, 202);
    assert.deepEqual(f.stopped, [{ type: 'simple', taskId: '5b1f2c8e-3a4d-4e6f-9a0b-1c2d3e4f5a6b' }, { type: 'simple', taskId: undefined }]);
});
