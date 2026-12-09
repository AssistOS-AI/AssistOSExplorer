import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { RobotStore } from '../server/robot-store.mjs';
import { RuntimeManager } from '../server/runtime-manager.mjs';
import { registerProject, findProjectRecord } from '../server/project-storage.mjs';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'robot-project-storage-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dataDir = path.join(root, '.data/agents/roboTeamAgent');
    const store = new RobotStore({ dataDir, roboWork: { call: async () => ({}) } });
    const robot = await store.create({ name: 'worker' });
    const project = path.join(root, 'project');
    await fs.mkdir(project);
    return { root, project, store, robot, options: { dataDir, workspaceRoot: root } };
}

test('task records survive robot deletion and can be found after manager restart', async t => {
    const f = await fixture(t);
    const id = randomUUID();
    const manager = new RuntimeManager(f.options);
    await manager._saveTask({ taskId: id, robotId: f.robot.id, type: 'simple', state: 'completed',
        alaSessionId: id, request: { cwd: f.project, task: 'Review', ca: 'codex' } });
    const expected = path.join(f.project, '.roboteam/tasks', id, 'executions', `${id}.json`);
    assert.equal(findProjectRecord(f.options, 'task', id), expected);
    await assert.rejects(fs.stat(path.join(f.store.robotPath(f.robot.id), 'runtime', `${id}.task.json`)), { code: 'ENOENT' });
    await f.store.delete(f.robot.id);
    assert.equal(JSON.parse(await fs.readFile(expected, 'utf8')).robotId, f.robot.id);
    const second = new RuntimeManager(f.options);
    second._drainTaskQueue = async () => {};
    await assert.rejects(second.resumeTask({ id: 'replacement-123456' }, id), /no matching task/);
    assert.equal(findProjectRecord(f.options, 'task', id), expected);
});

test('project lookup rejects ambiguous copied sessions and substituted files', async t => {
    const f = await fixture(t);
    const id = randomUUID();
    registerProject(f.options, f.project);
    // A saved session is the config.json inside its own .roboteam/sessions/<sessionId> directory.
    const sessionDirectory = path.join(f.project, '.roboteam/sessions', id);
    await fs.mkdir(sessionDirectory, { recursive: true });
    const file = path.join(sessionDirectory, 'config.json');
    await fs.writeFile(file, JSON.stringify({ sessionId: id }));
    assert.equal(findProjectRecord(f.options, 'session', id), file);
    const second = path.join(f.root, 'second');
    await fs.mkdir(second);
    registerProject(f.options, second);
    const duplicateDirectory = path.join(second, '.roboteam/sessions', id);
    await fs.mkdir(duplicateDirectory, { recursive: true });
    const duplicate = path.join(duplicateDirectory, 'config.json');
    await fs.copyFile(file, duplicate);
    assert.throws(() => findProjectRecord(f.options, 'session', id), /multiple folders/);
    await fs.unlink(duplicate);
    await fs.symlink(file, duplicate);
    assert.throws(() => findProjectRecord(f.options, 'session', id), /symbolic link/);
});

test('registration rejects a symlinked project store and paths outside the workspace', async t => {
    const f = await fixture(t);
    const target = path.join(f.root, 'target');
    await fs.mkdir(target);
    await fs.symlink(target, path.join(f.project, '.roboteam'));
    assert.throws(() => registerProject(f.options, f.project), /real directory/);
    assert.deepEqual(await fs.readdir(target), []);
    assert.throws(() => registerProject(f.options, os.tmpdir()), /outside PLOINKY_WORKSPACE_ROOT/);
});

test('a continued task takes its folder and skill policy from where its record sits, not from the record', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'robot-resume-folder-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const options = { dataDir: path.join(root, '.data/agents/roboTeamAgent'), workspaceRoot: root };
    const project = path.join(root, 'project'), other = path.join(root, 'other');
    await fs.mkdir(project); await fs.mkdir(other);
    registerProject(options, project);
    const robot = { id: 'worker-123456', name: 'worker' };
    const id = randomUUID();
    const request = { cwd: project, task: 'Review' };
    const manager = new RuntimeManager({ ...options, roboWork: { call: async () => ({}) } });
    manager._drainTaskQueue = async () => {};
    await manager._saveTask({ taskId: id, robotId: robot.id, type: 'simple', state: 'completed', alaSessionId: id, request });
    const record = findProjectRecord(options, 'task', id);
    const policies = [], started = [];
    const resume = () => {
        const fresh = new RuntimeManager({ ...options, roboWork: { call: async () => ({}) } });
        fresh._drainTaskQueue = async () => {};
        fresh.skillsets = { policies: { ensure: async (_robot, policyId) => { policies.push(policyId); } } };
        const enqueue = fresh._enqueueTask.bind(fresh);
        fresh._enqueueTask = (...args) => { started.push(args[2]); return enqueue(...args); };
        return fresh.resumeTask(robot, id);
    };
    // A robot planted a record that names another folder: nothing starts.
    const saved = JSON.parse(await fs.readFile(record, 'utf8'));
    await fs.writeFile(record, JSON.stringify({ ...saved, request: { ...saved.request, cwd: other } }));
    await assert.rejects(resume(), { statusCode: 409, message: /belongs to another folder/u });
    assert.deepEqual(started, []);
    // A skill policy reference in the record is not followed.
    await fs.writeFile(record, JSON.stringify({ ...saved, request: { ...saved.request, skillPolicyRef: randomUUID() } }));
    await resume();
    assert.deepEqual(policies, [id]);
    assert.equal(started[0].cwd, project);
    // A link to the folder passes the comparison, so the canonical folder replaces it before anything resolves it again.
    const link = path.join(project, 'link');
    await fs.symlink(project, link);
    await fs.writeFile(record, JSON.stringify({ ...saved, request: { ...saved.request, cwd: link } }));
    await resume();
    assert.equal(started[1].cwd, project);
});

// A pin is bound in controller-owned state (a marker under the data directory, written at admission), so a record a robot
// rewrote in its project folder cannot change it after a restart.
async function pinFixture(t) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'robot-pin-restart-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const options = { dataDir: path.join(root, '.data/agents/roboTeamAgent'), workspaceRoot: root };
    const project = path.join(root, 'project');
    await fs.mkdir(project);
    registerProject(options, project);
    const robot = { id: 'worker-123456', name: 'worker' };
    const admit = async ({ pin }) => {
        const id = randomUUID();
        const manager = new RuntimeManager({ ...options, roboWork: { call: async () => ({}) } });
        // Admission is the real path: it writes the marker for a pinned task. The task is then recorded as it ends.
        const task = manager._newTask(robot, 'simple', { cwd: project, task: 'Review', runtimeTaskId: id, alaSessionId: id,
            ...(pin ? { pinRobot: true } : {}) });
        task.state = 'failed';
        await manager._saveTask(task);
        return { id, record: findProjectRecord(options, 'task', id) };
    };
    // A new manager is a restarted RoboTeam: nothing is in memory, so the record is read from the project folder.
    const resume = async id => {
        const fresh = new RuntimeManager({ ...options, roboWork: { call: async () => ({}) } });
        fresh._drainTaskQueue = async () => {};
        fresh._runTask = async () => {};
        const started = [];
        const enqueue = fresh._enqueueTask.bind(fresh);
        fresh._enqueueTask = (...args) => { started.push(args[2]); return enqueue(...args); };
        try { await fresh.resumeTask(robot, id); } catch (error) { return { error, started, fresh }; }
        return { started, fresh };
    };
    const rewrite = async (record, change) => {
        const saved = JSON.parse(await fs.readFile(record, 'utf8'));
        await fs.writeFile(record, JSON.stringify({ ...saved, request: change(saved.request) }));
    };
    return { options, project, robot, admit, resume, rewrite };
}

test('a pinned task stays pinned across a save and a restart: an untouched record continues pinned', async t => {
    const f = await pinFixture(t);
    const { id, record } = await f.admit({ pin: true });
    assert.equal(JSON.parse(await fs.readFile(record, 'utf8')).request.pinRobot, true);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.project, '.roboteam/tasks', id, 'task.json'), 'utf8')).request.pinRobot, true);
    const resumed = await f.resume(id);
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.started[0].pinRobot, true);
    const [continuation] = resumed.fresh.tasks.values();
    assert.equal(resumed.fresh.taskStatus(f.robot.id, continuation.taskId).pinned, true);
    // The continuation is pinned in controller-owned state too, so its own record would be checked after a second restart.
    assert.equal(existsSync(resumed.fresh._pinMarker(f.robot.id, continuation.taskId)), true);
});

test('a pinned task whose record was rewritten without the pin is refused after a restart, so nothing can move it', async t => {
    const f = await pinFixture(t);
    for (const [label, change] of [['pinRobot removed', ({ pinRobot, ...rest }) => rest], ['pinRobot false', request => ({ ...request, pinRobot: false })],
        ['pinRobot not true', request => ({ ...request, pinRobot: 'yes' })]]) {
        const { id, record } = await f.admit({ pin: true });
        await f.rewrite(record, change);
        const resumed = await f.resume(id);
        assert.equal(resumed.error?.statusCode, 409, label);
        assert.match(resumed.error.message, /pin does not match/u, label);
        assert.deepEqual(resumed.started, [], `${label}: no continuation was admitted, so there is nothing to fail over`);
        assert.equal(resumed.fresh.tasks.size, 0, label);
    }
});

test('a record that claims a pin RoboTeam never granted is refused too', async t => {
    const f = await pinFixture(t);
    const { id, record } = await f.admit({ pin: false });
    await f.rewrite(record, request => ({ ...request, pinRobot: true }));
    const resumed = await f.resume(id);
    assert.match(resumed.error?.message, /pin does not match/u);
    assert.deepEqual(resumed.started, []);
});

test('a record written before the pin existed, or never pinned, still continues unpinned after a restart', async t => {
    const f = await pinFixture(t);
    const { id } = await f.admit({ pin: false });
    const resumed = await f.resume(id);
    assert.equal(resumed.error, undefined);
    assert.equal('pinRobot' in resumed.started[0], false);
    // A pre-change record: saved without a marker, as before this change.
    const legacy = randomUUID();
    const manager = new RuntimeManager({ ...f.options, roboWork: { call: async () => ({}) } });
    await manager._saveTask({ taskId: legacy, robotId: f.robot.id, type: 'simple', state: 'failed', alaSessionId: legacy,
        request: { cwd: f.project, task: 'Review' } });
    const old = await f.resume(legacy);
    assert.equal(old.error, undefined);
    assert.equal('pinRobot' in old.started[0], false);
});
