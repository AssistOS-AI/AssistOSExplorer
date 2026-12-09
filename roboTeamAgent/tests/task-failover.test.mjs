import test from 'node:test';
import assert from 'node:assert/strict';
import { retryUnavailableTask } from '../server/task-failover.mjs';

function fixture() {
    const robots = [{ id: 'one', name: 'One', codingAgents: ['codex'] }, { id: 'two', name: 'Two', codingAgents: ['codex'] },
        { id: 'three', name: 'Three', codingAgents: ['codex'] }];
    const starts = [], copies = [], saves = [];
    const manager = { deletedRobots: new Set(), manualControl: new Map(), guiBusy: () => false,
        robotStore: { list: async () => robots },
        skillsets: { policies: { copyForFailover: async (...args) => { copies.push(args); return true; } } },
        startTask: (robot, type, request) => { starts.push({ robot, type, request }); return { taskId: request.runtimeTaskId }; },
        _saveTask: async task => { saves.push(structuredClone(task)); },
    };
    const task = { taskId: 'original', robotId: 'one', type: 'simple', state: 'failed', alaSessionId: 'old-session', logTail: '',
        request: { cwd: '/workspace/project', task: 'Build the report', ca: 'auto', ownerPrincipal: 'user:alice', skillPolicyRef: 'old-policy',
            systemPrompt: 'Use only the supplied sources', environment: 'node' },
        availabilityFailure: { source: 'ala', agent: 'codex', category: 'credits' } };
    return { manager, robots, task, starts, copies, saves };
}

test('direct failover keeps the request, owner and folder but starts a fresh session and records the replacement', async () => {
    const f = fixture();
    f.task.request.resumeSession = true;
    assert.equal(await retryUnavailableTask(f.manager, f.robots[0], f.task), true);
    const next = f.starts[0];
    assert.equal(next.robot.id, 'two');
    assert.equal(next.request.ownerPrincipal, 'user:alice');
    assert.equal(next.request.cwd, '/workspace/project');
    assert.equal(next.request.environment, 'node');
    assert.equal(next.request.systemPrompt, f.task.request.systemPrompt);
    assert.equal(next.request.resumeSession, undefined);
    assert.notEqual(next.request.alaSessionId, 'old-session');
    assert.equal(next.request.skillPolicyRef, next.request.alaSessionId);
    assert.deepEqual(next.request.availabilityAttemptedRobots, ['one']);
    assert.match(next.request.task, /Build the report/);
    assert.match(next.request.task, /do not repeat completed external actions/);
    assert.equal(f.task.replacement.taskId, next.request.runtimeTaskId);
    assert.equal(f.saves.length, 1);
    await retryUnavailableTask(f.manager, f.robots[0], f.task);
    assert.equal(f.starts.length, 1);
});

test('direct retries skip previously failed robots and stop after all compatible candidates fail', async () => {
    const f = fixture();
    await retryUnavailableTask(f.manager, f.robots[0], f.task);
    const second = { ...f.task, taskId: 'second', robotId: 'two', request: f.starts[0].request, replacement: undefined };
    await retryUnavailableTask(f.manager, f.robots[1], second);
    assert.equal(f.starts[1].robot.id, 'three');
    const last = { ...second, robotId: 'three', request: f.starts[1].request, replacement: undefined };
    assert.equal(await retryUnavailableTask(f.manager, f.robots[2], last), false);
    assert.equal(f.starts.length, 2);
});

test('no restart without native evidence, with cancellation, shutdown or workflow ownership', async () => {
    for (const change of [f => { f.task.availabilityFailure = null; }, f => { f.task.state = 'completed'; },
        f => { f.task.cancelRequested = true; }, f => { f.manager.shuttingDown = true; },
        f => { f.task.request.failoverPromptUnavailable = true; }, f => { f.task.request.workflowRunId = 'flow'; }, f => { f.manager.deletedRobots.add('one'); },
        f => { f.manager.manualControl.set('one', 'original'); }]) {
        const f = fixture(); change(f);
        assert.equal(await retryUnavailableTask(f.manager, f.robots[0], f.task), false);
        assert.equal(f.starts.length, 0);
    }
});

test('a pinned task is never moved: it stays failed with no copy, replacement or save, while the same task unpinned is moved', async () => {
    const pinned = fixture();
    pinned.task.request.pinRobot = true;
    assert.equal(await retryUnavailableTask(pinned.manager, pinned.robots[0], pinned.task), false);
    assert.equal(pinned.starts.length, 0);
    assert.equal(pinned.copies.length, 0);
    assert.equal(pinned.saves.length, 0);
    assert.equal(pinned.task.replacement, undefined);
    assert.equal(pinned.task.state, 'failed');
    const unpinned = fixture();
    assert.equal(await retryUnavailableTask(unpinned.manager, unpinned.robots[0], unpinned.task), true);
    assert.equal(unpinned.starts.length, 1);
    assert.equal(unpinned.starts[0].request.pinRobot, undefined);
});

test('matching respects native model/backend, GUI capability and effective skill policy', async () => {
    const f = fixture();
    f.task.type = 'browser'; f.task.request.ca = 'codex'; f.task.request.model = 'gpt-test';
    f.robots[1].codingAgents = ['pi'];
    f.manager.skillsets.policies.copyForFailover = async () => false;
    assert.equal(await retryUnavailableTask(f.manager, f.robots[0], f.task), false);
    f.manager.skillsets.policies.copyForFailover = async () => true;
    assert.equal(await retryUnavailableTask(f.manager, f.robots[0], f.task), true);
    assert.equal(f.starts[0].robot.id, 'three');
    assert.equal(f.starts[0].request.ca, 'codex');
    assert.equal(f.starts[0].request.model, 'gpt-test');
});

test('a stop during matching prevents a prepared replacement from launching', async () => {
    const f = fixture();
    f.manager.skillsets.policies.copyForFailover = async () => { f.task.cancelRequested = true; return true; };
    assert.equal(await retryUnavailableTask(f.manager, f.robots[0], f.task), false);
    assert.equal(f.starts.length, 0);
});


test('a replacement receives the original objective and later continuation instructions', async () => {
    const f = fixture();
    f.task.request.task = 'Also include December';
    f.task.request.failoverOriginalPrompt = 'Build the report\n\nContinuation request:\nAlso include December';
    await retryUnavailableTask(f.manager, f.robots[0], f.task);
    assert.match(f.starts[0].request.task, /Build the report/);
    assert.match(f.starts[0].request.task, /Also include December/);
});
