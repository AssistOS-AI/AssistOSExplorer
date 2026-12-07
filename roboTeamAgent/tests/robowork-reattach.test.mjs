import assert from 'node:assert/strict';
import test from 'node:test';
import { RoboFlowService } from '../server/roboflow/roboflow-service.mjs';
import { Subflows } from '../server/roboflow/subflows.mjs';

function fixture({ state = 'running', remoteState = 'running', matched = true, human = false } = {}) {
    const instance = { id: 'phase-one', robotId: 'robot-abc', runtimeTaskId: 'task-one', state };
    const flow = { id: 'flow-one', status: human ? 'paused' : 'running', instances: [instance],
        ...(human ? { humanInput: { runtimeTaskId: 'task-one', instanceId: 'phase-one', status: 'pending', executionEnded: false } } : {}) };
    const output = [];
    const service = Object.create(RoboFlowService.prototype);
    const task = { taskId: 'task-one', robotId: 'robot-abc', remoteState,
        request: { workflowRunId: matched ? flow.id : 'other-flow', workflowInstanceId: instance.id } };
    Object.assign(service, { presets: [], bindings: new Map(), generations: new Map(),
        robotStore: {},
        registry: { initialize: async () => {} }, scheduler: { initialize() {} },
        runtimeManager: { recoveredTask: () => task },
        _loadPresets: async () => {},
        _serialize: async (_id, action) => action(),
        store: { initialize: async () => {}, list: async () => [flow],
            subscribe() {},
            update: async (_id, update) => { update(flow); return flow; }, get: async () => flow,
            writeOutput: async (...args) => { output.push(args); } },
    });
    return { service, flow, instance, output };
}

test('restart keeps only a matching live RoboWork phase running and restores its callback binding', async () => {
    const { service, flow, instance } = fixture();
    await service.initialize();
    assert.equal(flow.status, 'running');
    assert.equal(instance.state, 'running');
    assert.deepEqual(service.bindings.get('task-one'), { flowId: flow.id, instanceId: instance.id, manual: true });
    for (const options of [{ matched: false }, { remoteState: 'interrupted' }]) {
        const stopped = fixture(options);
        await stopped.service.initialize();
        assert.equal(stopped.flow.status, 'paused');
        assert.equal(stopped.instance.state, 'paused');
        assert.equal(stopped.instance.systemRecovery, true);
        if (options.matched === false) assert.equal(stopped.service.bindings.size, 0);
    }
});

test('a completed resident run replays its terminal outcome instead of being executed again', async () => {
    const { service, flow, instance } = fixture({ remoteState: 'exited' });
    await service.initialize();
    assert.equal(flow.status, 'running');
    assert.equal(instance.systemRecovery, undefined);
    assert.ok(service.bindings.has('task-one'));
});

test('an explicit pause wins over a resident run still stopping during restart', async () => {
    const { service, flow, instance } = fixture({ state: 'paused', remoteState: 'stopping' });
    flow.pauseRequested = true;
    await service.initialize();
    assert.equal(flow.status, 'paused');
    assert.equal(instance.systemRecovery, undefined);
});

test('a pending human question remains attached only while its RoboWork run is live', async () => {
    const live = fixture({ human: true, state: 'paused' });
    await live.service.initialize();
    assert.equal(live.flow.status, 'paused');
    assert.equal(live.flow.humanInput.executionEnded, false);
    assert.equal(live.service.bindings.has('task-one'), true);
    const ended = fixture({ human: true, state: 'paused', remoteState: 'exited' });
    await ended.service.initialize();
    assert.equal(ended.flow.humanInput.executionEnded, true);
});

test('replayed phase progress rebuilds the engine without duplicating workflow output', async () => {
    const { service, output } = fixture();
    await service.initialize();
    service.onRuntimeTaskEvent({ kind: 'progress', taskId: 'task-one', chunk: 'old', replayed: true });
    service.onRuntimeTaskEvent({ kind: 'progress', taskId: 'task-one', chunk: 'new' });
    await new Promise(setImmediate);
    assert.equal(output.length, 1);
    assert.equal(output[0][2], 'new');
});

test('a paused child does not pause its parent while another child is running', async () => {
    const phase = { id: 'join', creatorInstanceId: 'creator', childFlowIds: ['one', 'two'], state: 'running' };
    const parent = { id: 'parent', status: 'running', instances: [phase] };
    const first = { id: 'one', status: 'paused', instances: [{ state: 'paused' }] };
    const second = { id: 'two', status: 'running', instances: [{ state: 'running' }] };
    const records = new Map([parent, first, second].map(flow => [flow.id, flow]));
    const service = { store: { get: async id => records.get(id), update: async (id, edit) => edit(records.get(id)) },
        _derive: RoboFlowService.prototype._derive };
    const subflows = new Subflows(service);
    await subflows.reconcile(parent.id);
    assert.equal(parent.status, 'running');
    second.status = 'completed';
    await subflows.reconcile(parent.id);
    assert.equal(parent.status, 'paused');
    assert.equal(phase.systemRecovery, undefined);
});
