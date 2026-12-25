import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { RuntimeManager } from '../server/runtime-manager.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 10000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('condition was not reached in time');
        await sleep(10);
    }
};
const identityOf = async folder => { const stat = await fs.stat(folder, { bigint: true }); return `${stat.dev}:${stat.ino}`; };
const exists = folder => fs.access(folder).then(() => true, () => false);

// A RoboWork double that keeps one run per wrapper. A stopped run stays "stopping" for stopMs before it exits,
// like a robot that takes several seconds to stop. `listing` replaces the run_list answer when a test needs it.
async function fixture(t, { stopMs = 0, closeWrapperOnStop = 'exit' } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-run-status-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'work');
    await fs.mkdir(workspace);
    const runs = new Map();
    const calls = [];
    const wrappers = [];
    const roboWork = { listing: null, call: async (tool, input) => {
        calls.push({ tool, input });
        if (tool === 'run_list') {
            if (roboWork.listing) return roboWork.listing(input);
            return [...runs.values()].filter(run => run.robotId === input.robotId).map(run => ({ ...run }));
        }
        if (tool === 'run_stop') {
            const run = runs.get(input.runId);
            if (run && run.state === 'running') run.state = 'stopping';
            return { ok: true };
        }
        if (tool === 'robot_status') return { robots: [] };
        if (tool === 'gui_ensure') return { state: 'running', mode: input.mode, sessionUrl: '/own/session/', cwd: input.cwd };
        return {};
    } };
    const spawnImpl = (_command, args) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
        child.kill = () => true;
        const robotId = args[args.indexOf('--robot-id') + 1];
        const runId = `run-${wrappers.length + 1}`;
        const wrapper = { child, runId, stops: 0, closed: false };
        wrappers.push(wrapper);
        let stdin = '';
        const close = code => {
            if (wrapper.closed) return;
            wrapper.closed = true;
            child.stdout.end(); child.stderr.end();
            child.emit('close', code, null);
        };
        // A finished turn ends its run and, like the copilot engine, releases it, so RoboWork no longer lists it.
        wrapper.finish = () => { runs.delete(runId); close(0); };
        child.stdin.on('data', chunk => {
            stdin += chunk;
            const lines = stdin.split('\n');
            stdin = lines.pop();
            for (const line of lines) {
                if (JSON.parse(line).type !== 'stop') continue;
                wrapper.stops += 1;
                const run = runs.get(runId);
                run.state = 'stopping';
                if (closeWrapperOnStop === 'at-once') close(130);
                setTimeout(() => {
                    run.state = 'exited';
                    wrapper.exitedAt = Date.now();
                    if (closeWrapperOnStop === 'exit') close(130);
                }, stopMs).unref();
            }
        });
        setImmediate(() => {
            runs.set(runId, { runId, robotId, state: 'running', tag: { kind: 'task' } });
            child.stderr.write(`@@ALA_EVENT@@${JSON.stringify({ type: 'run-started', runId })}\n`);
        });
        return child;
    };
    const manager = new RuntimeManager({ dataDir: path.join(root, 'data'), workspaceRoot: root, roboWork, spawnImpl,
        agentEnvironments: { require: async () => ({}) } });
    t.after(() => manager.stopAll());
    return { root, workspace, manager, roboWork, runs, calls, wrappers };
}

test('a stopped task reports its run as going until the robot process has exited; stopping it by task id leaves another task running', async t => {
    const f = await fixture(t, { stopMs: 3000 });
    const robot = { id: 'slow-stop-a1b2c3', name: 'Slow Stop' };
    const first = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'First' });
    const second = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Second' });
    const status = id => f.manager.taskStatus(robot.id, id);
    await until(() => f.wrappers.length === 2 && f.runs.size === 2 && status(first.taskId).runId && status(second.taskId).runId);
    assert.equal(status(first.taskId).runActive, true);
    assert.equal(status(second.taskId).runActive, true);
    // Concurrent Simple tasks spawn in no fixed order; each wrapper is found by the run its task reports.
    const one = f.wrappers.find(wrapper => wrapper.runId === status(first.taskId).runId);
    const two = f.wrappers.find(wrapper => wrapper.runId === status(second.taskId).runId);
    assert.notEqual(one, two);

    const stop = f.manager.stopTask(robot, 'simple', first.taskId);
    assert.deepEqual(Object.keys(stop).sort(), ['state', 'taskId'], 'the stop answer keeps its shape');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(status(first.taskId).state, 'paused', 'state keeps its existing meaning: the stop was accepted');
    const stoppedAt = Date.now();
    const samples = [];
    while (status(first.taskId).runActive) {
        samples.push({ at: Date.now(), exited: one.exitedAt !== undefined, state: status(first.taskId).state });
        assert.ok(Date.now() - stoppedAt < 10000, 'the run is reported ended after the robot process exits');
        await sleep(100);
    }
    const endedAt = Date.now();
    assert.ok(one.exitedAt, 'the robot process exited');
    assert.ok(endedAt >= one.exitedAt, 'never reported ended before the robot process exited');
    assert.ok(endedAt - stoppedAt >= 2900, `reported going for the whole stop (${endedAt - stoppedAt} ms)`);
    assert.ok(samples.filter(sample => !sample.exited).length >= 20, 'sampled several seconds of "still going"');
    assert.ok(samples.every(sample => sample.state === 'paused'), 'state stays paused while the run is still going');

    assert.equal(one.stops, 1);
    assert.equal(two.stops, 0, 'the other task never received a stop');
    assert.deepEqual(f.calls.filter(call => call.tool === 'run_stop').map(call => call.input.runId), [one.runId]);
    assert.equal(status(second.taskId).state, 'running');
    assert.equal(status(second.taskId).runActive, true);
    assert.equal(f.runs.get(two.runId).state, 'running');

    two.finish();
    await until(() => status(second.taskId).state === 'completed' && status(second.taskId).runActive === false);
});

test('a closed wrapper is not proof: the run stays going while RoboWork lists it live or cannot answer', async t => {
    const f = await fixture(t, { stopMs: 2500, closeWrapperOnStop: 'at-once' });
    const robot = { id: 'lost-wrapper-a1b2c3', name: 'Lost Wrapper' };
    const started = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Work' });
    const status = () => f.manager.taskStatus(robot.id, started.taskId);
    await until(() => f.runs.size === 1 && status().runId);
    let unavailable = true;
    f.roboWork.listing = input => {
        if (unavailable) throw Object.assign(new Error('RoboWork is temporarily unavailable'), { code: 'ROBOWORK_UNAVAILABLE' });
        return [...f.runs.values()].filter(run => run.robotId === input.robotId);
    };
    f.manager.stopTask(robot, 'simple', started.taskId);
    await until(() => f.wrappers[0].closed);
    await sleep(800);
    assert.equal(status().runActive, true, 'no RoboWork answer keeps the run going');
    f.roboWork.listing = () => ({ unexpected: true });
    await sleep(600);
    assert.equal(status().runActive, true, 'an answer that is not a run list keeps the run going');
    f.roboWork.listing = null;
    unavailable = false;
    assert.equal(f.runs.get(f.wrappers[0].runId).state, 'stopping');
    await until(() => f.wrappers[0].exitedAt !== undefined, 5000);
    await until(() => status().runActive === false, 7000);
    assert.equal(status().state, 'paused');
});

test('a run RoboWork no longer lists, or lists as ended, is not going; a task stopped before it ran never was', async t => {
    const f = await fixture(t);
    const robot = { id: 'never-ran-a1b2c3', name: 'Never Ran' };
    const queued = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Never' });
    f.manager.stopTask(robot, 'simple', queued.taskId);
    await new Promise(resolve => setImmediate(resolve));
    await sleep(20);
    assert.equal(f.manager.taskStatus(robot.id, queued.taskId).state, 'paused');
    assert.equal(f.manager.taskStatus(robot.id, queued.taskId).runActive, false);
    assert.equal(f.wrappers.length, 0);

    const finished = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Finish' });
    await until(() => f.wrappers.length === 1 && f.runs.size === 1);
    assert.equal(f.manager.taskStatus(robot.id, finished.taskId).runActive, true);
    f.wrappers[0].finish();
    await until(() => f.manager.taskStatus(robot.id, finished.taskId).state === 'completed');
    await until(() => f.manager.taskStatus(robot.id, finished.taskId).runActive === false, 2000);

    // A run RoboWork still lists, but as exited, has ended too.
    const exited = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Exit' });
    await until(() => f.wrappers.length === 2 && f.runs.size === 1);
    f.runs.get(f.wrappers[1].runId).state = 'exited';
    f.wrappers[1].child.stdout.end(); f.wrappers[1].child.stderr.end();
    f.wrappers[1].child.emit('close', 0, null);
    await until(() => f.manager.taskStatus(robot.id, exited.taskId).state === 'completed');
    await until(() => f.manager.taskStatus(robot.id, exited.taskId).runActive === false, 2000);
});

test('a start whose working folder was swapped is refused before anything is written or mounted', async t => {
    const f = await fixture(t);
    const robot = { id: 'swapped-a1b2c3', name: 'Swapped' };
    const recorded = await identityOf(f.workspace);
    const original = path.join(f.root, 'work.old');
    await fs.rename(f.workspace, original);
    await fs.mkdir(f.workspace);
    for (const type of ['simple', 'desktop']) {
        const refused = f.manager.startTask(robot, type, { cwd: f.workspace, task: 'Swapped', expectedCwdIdentity: recorded });
        await until(() => ['failed', 'completed'].includes(f.manager.taskStatus(robot.id, refused.taskId).state));
        const status = f.manager.taskStatus(robot.id, refused.taskId);
        assert.equal(status.state, 'failed');
        assert.match(status.error, /not the one the caller expected/);
        assert.equal(status.runActive, false);
    }
    const malformed = f.manager.startTask(robot, 'simple', { cwd: original, task: 'Malformed', expectedCwdIdentity: 'folder-a' });
    await until(() => f.manager.taskStatus(robot.id, malformed.taskId).state === 'failed');
    assert.match(f.manager.taskStatus(robot.id, malformed.taskId).error, /expectedCwdIdentity/);
    await sleep(50);
    assert.equal(f.wrappers.length, 0, 'no wrapper, so no RoboWork run, was started');
    assert.deepEqual(f.calls.filter(call => ['robot_ensure', 'gui_ensure', 'run_start'].includes(call.tool)), []);
    assert.equal(await exists(path.join(f.workspace, '.roboteam')), false, 'nothing written to the folder now at the path');
    assert.equal(await exists(path.join(original, '.roboteam')), false, 'nothing written to the moved original');

    const accepted = f.manager.startTask(robot, 'simple', { cwd: original, task: 'Matches', expectedCwdIdentity: recorded });
    await until(() => f.wrappers.length === 1);
    f.wrappers[0].finish();
    await until(() => f.manager.taskStatus(robot.id, accepted.taskId).state === 'completed');
});

test('a folder swapped while the task waits is refused before the robot starts', async t => {
    const f = await fixture(t);
    const robot = { id: 'late-swap-a1b2c3', name: 'Late Swap' };
    const recorded = await identityOf(f.workspace);
    let swap;
    const swapped = new Promise(resolve => { swap = resolve; });
    f.manager.agentEnvironments = { require: async () => { await swapped; return {}; } };
    const started = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Late', environment: 'repo/agent',
        expectedCwdIdentity: recorded });
    await until(() => f.calls.some(call => call.tool === 'robot_ensure'));
    await fs.rename(f.workspace, path.join(f.root, 'work.old'));
    await fs.mkdir(f.workspace);
    swap();
    await until(() => f.manager.taskStatus(robot.id, started.taskId).state === 'failed');
    assert.match(f.manager.taskStatus(robot.id, started.taskId).error, /not the one the caller expected/);
    assert.equal(f.wrappers.length, 0);
    assert.equal(await exists(path.join(f.workspace, '.roboteam')), false);
});

test('after a restart a reattached run is going while RoboWork lists it live, also when it is stopped before it reattaches', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'roboteam-run-status-reattach-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const robot = { id: 'reattach-a1b2c3', name: 'Reattach', codingAgents: ['codex'] };
    const taskId = '12345678-1234-4123-8123-123456789abc';
    const run = { runId: 'run-live', robotId: robot.id, state: 'running', startedAt: new Date().toISOString(),
        tag: { kind: 'task', taskId, type: 'simple', sessionId: taskId, request: { cwd: root, task: 'wait', ca: 'codex' } } };
    const stops = [];
    const manager = new RuntimeManager({ dataDir: path.join(root, 'data'), workspaceRoot: root,
        robotStore: { get: async id => (id === robot.id ? robot : null) },
        roboWork: { call: async (tool, input) => {
            if (tool === 'run_stop') { stops.push(input.runId); run.state = 'stopping'; return { ok: true }; }
            if (tool === 'run_list') return [{ ...run }];
            return tool === 'robot_status' ? { robots: [] } : {};
        } } });
    t.after(() => manager.stopAll());
    await manager.initialize();
    assert.equal(manager.taskStatus(robot.id, taskId).runActive, true);
    manager.stopTask(robot, 'simple', taskId);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stops, ['run-live']);
    assert.equal(manager.taskStatus(robot.id, taskId).state, 'paused');
    await sleep(700);
    assert.equal(manager.taskStatus(robot.id, taskId).runActive, true, 'RoboWork still lists the run as stopping');
    run.state = 'exited';
    await until(() => manager.taskStatus(robot.id, taskId).runActive === false, 3000);
});

test('a Desktop folder swapped while the robot workstation is busy is refused before the workstation mounts it', async t => {
    const f = await fixture(t);
    const robot = { id: 'gui-swap-a1b2c3', name: 'GUI Swap' };
    const recorded = await identityOf(f.workspace);
    let release;
    const busy = f.manager._serialize(robot.id, () => new Promise(resolve => { release = resolve; }));
    const started = f.manager.startTask(robot, 'desktop', { cwd: f.workspace, task: 'Look', expectedCwdIdentity: recorded });
    await until(() => f.manager.taskStatus(robot.id, started.taskId).state === 'starting' && release);
    await sleep(20);
    await fs.rename(f.workspace, path.join(f.root, 'work.old'));
    await fs.mkdir(f.workspace);
    release();
    await busy;
    await until(() => f.manager.taskStatus(robot.id, started.taskId).state === 'failed');
    assert.match(f.manager.taskStatus(robot.id, started.taskId).error, /not the one the caller expected/);
    assert.deepEqual(f.calls.filter(call => ['gui_ensure', 'robot_ensure', 'run_start'].includes(call.tool)), []);
    assert.equal(f.wrappers.length, 0);
    assert.equal(await exists(path.join(f.workspace, '.roboteam')), false);
});

test('stopping a task that already ended by its id leaves it as it ended and stops no run', async t => {
    const f = await fixture(t);
    const robot = { id: 'ended-a1b2c3', name: 'Ended' };
    const status = id => f.manager.taskStatus(robot.id, id);
    const completed = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Finish' });
    await until(() => f.wrappers.length === 1 && status(completed.taskId)?.runId);
    f.wrappers[0].child.stdout.write('the report');
    f.wrappers[0].finish();
    await until(() => status(completed.taskId).state === 'completed' && status(completed.taskId).runActive === false);
    const failed = f.manager.startTask(robot, 'simple', { cwd: f.workspace, task: 'Fail' });
    await until(() => f.wrappers.length === 2 && status(failed.taskId)?.runId);
    f.runs.delete(f.wrappers[1].runId);
    f.wrappers[1].child.stdout.end(); f.wrappers[1].child.stderr.end();
    f.wrappers[1].child.emit('close', 1, null);
    await until(() => status(failed.taskId).state === 'failed' && status(failed.taskId).runActive === false);
    const before = [status(completed.taskId), status(failed.taskId)];
    await sleep(5);
    for (const ended of [completed, failed]) f.manager.stopTask(robot, 'simple', ended.taskId);
    await new Promise(resolve => setImmediate(resolve));
    for (const [index, ended] of [completed, failed].entries()) {
        const after = status(ended.taskId);
        assert.equal(after.state, before[index].state);
        assert.equal(after.completedAt, before[index].completedAt);
        assert.equal(after.result, before[index].result);
        assert.equal(after.error, before[index].error);
        assert.equal(after.runActive, false);
    }
    assert.equal(status(completed.taskId).result, 'the report');
    assert.deepEqual(f.calls.filter(call => call.tool === 'run_stop'), [], 'no run_stop for an ended run');
    assert.deepEqual(f.wrappers.map(wrapper => wrapper.stops), [0, 0]);
});

async function startWorkstation(f, type, workflow = true) {
    const robot = { id: 'demo-a1b2c3', name: 'Demo' };
    const { taskId } = f.manager.startTask(robot, type, { cwd: f.workspace, task: 'Look',
        ...(workflow ? { workflowRunId: 'flow', workflowInstanceId: 'phase' } : {}) });
    const status = () => f.manager.taskStatus(robot.id, taskId);
    await until(() => status().runId || status().state === 'failed');
    assert.ok(status().runId, status().error);
    return { robot, taskId, status, stops: () => f.calls.filter(call => call.tool === 'gui_stop').map(call => call.input) };
}

test('a workflow releases its browser once after the phase and resident run both finish', async t => {
    const f = await fixture(t);
    const { robot, taskId, status, stops } = await startWorkstation(f, 'browser');
    f.wrappers[0].finish();
    await until(() => !status().runActive);
    assert.deepEqual(stops(), []);
    f.manager.releaseWorkflowSession(taskId);
    f.manager.releaseWorkflowSession(taskId);
    await until(() => f.manager.status(robot.id).state === 'stopped');
    assert.deepEqual(stops(), [{ robotId: robot.id, mode: 'browser' }]);
    assert.equal(status().state, 'completed');
});

test('termination waits for the desktop run to exit even if its wrapper closes first', async t => {
    const f = await fixture(t, { stopMs: 400, closeWrapperOnStop: 'at-once' });
    const { robot, taskId, stops } = await startWorkstation(f, 'desktop');
    f.manager.releaseWorkflowSession(taskId);
    f.manager.stopTask(robot, 'desktop', taskId);
    await until(() => f.wrappers[0].closed);
    assert.deepEqual(stops(), []);
    await until(() => stops().length);
    assert.ok(f.wrappers[0].exitedAt);
    assert.deepEqual(stops(), [{ robotId: robot.id, mode: 'desktop' }]);
});

test('a late workflow release cannot close a browser reopened by a person', async t => {
    const f = await fixture(t);
    const { robot, taskId, status, stops } = await startWorkstation(f, 'browser');
    f.wrappers[0].finish();
    await until(() => !status().runActive);
    const opened = f.manager.start(robot, 'browser');
    f.manager.releaseWorkflowSession(taskId);
    await opened;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stops(), []);
    assert.equal(f.manager.status(robot.id).state, 'running');
});

test('standalone desktop tasks retain the visible session', async t => {
    const f = await fixture(t);
    const { robot, taskId, status, stops } = await startWorkstation(f, 'desktop', false);
    f.wrappers[0].finish();
    await until(() => !status().runActive);
    f.manager.releaseWorkflowSession(taskId);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(stops(), []);
    assert.equal(f.manager.status(robot.id).state, 'running');
});

test('a busy robot defers workflow cleanup without stopping another run', async t => {
    const f = await fixture(t);
    const { robot, taskId, status, stops } = await startWorkstation(f, 'desktop');
    f.wrappers[0].finish();
    await until(() => !status().runActive);
    const call = f.roboWork.call;
    f.runs.set('other', { robotId: robot.id, runId: 'other', state: 'running' });
    f.roboWork.call = async (tool, input) => {
        const result = await call(tool, input);
        if (tool === 'gui_stop' && f.runs.has('other')) throw new Error('stop the robot run before its container');
        return result;
    };
    f.manager.releaseWorkflowSession(taskId);
    await until(() => stops().length > 0);
    assert.equal(f.manager.status(robot.id).state, 'running');
    f.runs.delete('other');
    await until(() => f.manager.status(robot.id).state === 'stopped');
    assert.equal(f.calls.some(call => call.tool === 'run_stop'), false);
    assert.equal(status().state, 'completed');
});

test('queued graphical work can claim the same browser before the old run exits', async t => {
    const f = await fixture(t);
    const { robot, taskId, status, stops } = await startWorkstation(f, 'browser');
    const next = f.manager.startTask(robot, 'browser', { cwd: f.workspace, task: 'Next' });
    f.manager.releaseWorkflowSession(taskId);
    f.wrappers[0].child.emit('close', 0, null);
    await until(() => f.manager.taskStatus(robot.id, next.taskId).runId);
    f.runs.delete(f.wrappers[0].runId);
    await until(() => !status().runActive);
    assert.deepEqual(stops(), []);
    assert.equal(f.manager.status(robot.id).state, 'running');
    f.wrappers[1].finish();
    await until(() => !f.manager.taskStatus(robot.id, next.taskId).runActive);
});
