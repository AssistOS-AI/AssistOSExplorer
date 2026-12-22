import { RobotExecutionHistory } from '../server/robot-execution-history.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RoboFlowService } from '../server/roboflow/roboflow-service.mjs';
import { normalizeWorkflow, workflowDefaultObjective, resolveWorkflowObjective } from '../server/roboflow/graph.mjs';
import { parseRoute } from '../server/roboflow/result-parser.mjs';
import { coverage, matchRobot, canRunWorkflow, robotSelections } from '../server/roboflow/skill-matching.mjs';

const task = (id, extras = {}) => ({ id, name: id, prompt: `Execute ${id}`, executionType: 'terminal', skillsets: [], ...extras });
const edge = (sourceTaskId, targetTaskId) => ({ id: `${sourceTaskId}-${targetTaskId}`, sourceTaskId, targetTaskId });
const graph = () => ({ id: 'example', name: 'Example', description: 'Example workflow', entryTaskId: 'a', tasks: [task('a'), task('b'), task('c')], edges: [edge('a', 'b'), edge('a', 'c'), edge('b', 'a')] });
const humanReport = text => `<<human-report>>\n${text}\n<<human-report>>`;
async function fixture(t, options = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'roboflow-graph-')));
    const robots = [{ id: 'default-id', name: 'default', codingAgents: ['codex'] }, { id: 'worker-id', name: 'worker', codingAgents: ['codex'] }];
    const started = [], stopped = [], messages = [], resumed = [];
    const robotStore = { list: async () => robots, getDefault: async () => robots.find(robot => robot.name === 'default'), get: async id => robots.find(robot => robot.id === id) };
    robotStore.executionHistory = new RobotExecutionHistory(path.join(root, 'history.sqlite'));
    t.after(() => robotStore.executionHistory.close());
    const runtimeManager = { resolveCwd: async value => value || root,
        startTask(robot, type, request) { started.push({ robot, type, request, taskId: request.runtimeTaskId }); return { taskId: request.runtimeTaskId, state: 'queued',
            ...(['browser', 'desktop'].includes(type) ? { sessionUrl: `/api/robots/${robot.id}/session/` } : {}) }; },
        stopTask(robot, type, id) { stopped.push(id); },
        sendTaskMessage(robot, taskId, prompt) { messages.push({ robot, taskId, prompt }); return { delivery: 'sent' }; },
        resumeTask(robot, taskId, prompt, options = {}) { resumed.push({ robot, taskId, prompt, nextTaskId: options.runtimeTaskId }); return { taskId: options.runtimeTaskId, state: 'queued' }; },
        guiBusy: options.guiBusy || (() => false) };
    const service = new RoboFlowService({ robotStore, runtimeManager, skillsets: { repositoriesClient: { listRepositories: async () => [{ name: 'DocumentationSkills', source: root, origin: 'local' }] }, start: async (robot, input, enqueue) => enqueue(robot) }, databaseFile: path.join(root, 'roboflow.sqlite'), workflowsDirectory: path.join(root, 'old'), random: () => .99,
        discoverSkillsets: async () => ({ skillsets: [], diagnostics: [] }), ...options });
    service.skillsets.repositoriesClient ||= { listRepositories: async () => [{ name: 'DocumentationSkills', source: root, origin: 'local' }] };
    await service.initialize();
    await service.presetReady;
    t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
    async function finish(index, result = 'Done', state = 'completed') {
        const taskId = typeof index === 'number' ? started[index].taskId : index;
        service.onRuntimeTaskEvent({ kind: 'terminal', taskId, result, state });
        while (service.chains.size) await Promise.allSettled(service.chains.values());
    }
    return { service, robots, started, stopped, messages, resumed, root, finish };
}

test('successful phases advance and finish using their native results without auxiliary files', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { effort: 'high' }), task('b')], edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    assert.equal(f.started[0].request.effort, 'high');
    await f.finish(0, humanReport('First phase finished'));
    const progressing = await f.service.getFlow(flow.id);
    assert.deepEqual(progressing.instances.map(instance => instance.state), ['completed', 'queued']);
    await f.finish(1, humanReport('All work finished'));
    const completed = await f.service.getFlow(flow.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.result, humanReport('All work finished'));
    assert.equal(f.resumed.length, 0);
});

test('a workflow releases each graphical workstation on completion or failure', async t => {
    const f = await fixture(t);
    const released = [];
    f.service.runtimeManager.releaseWorkflowSession = id => released.push(id);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { executionType: 'browser' }),
        task('b', { executionType: 'desktop' })], edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0);
    assert.deepEqual(released, [f.started[0].taskId]);
    await f.finish(1, 'Error', 'failed');
    assert.equal((await f.service.getFlow(flow.id)).status, 'failed');
    assert.deepEqual(released, f.started.map(entry => entry.taskId));
});

test('a paused graphical phase keeps its workstation until termination', async t => {
    const f = await fixture(t);
    const released = [];
    f.service.runtimeManager.releaseWorkflowSession = id => released.push(id);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { executionType: 'desktop' })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.pauseFlow(flow.id);
    assert.deepEqual(released, []);
    await f.service.terminateFlow(flow.id);
    assert.deepEqual(released, [f.started[0].taskId]);
});

test('flow observers see committed phase changes even when overall status is unchanged, but never failed transactions', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const events = [];
    const initialSubscribers = f.service.store.subscribers.size;
    const unsubscribe = f.service.subscribeFlow(flow.id, event => {
        if (event.kind === 'flow') events.push(f.service.store.getSync(flow.id));
    });
    await assert.rejects(f.service.store.update(flow.id, record => { record.error = 'Not committed'; throw new Error('Rollback'); }), /Rollback/);
    assert.equal(events.length, 0); assert.equal((await f.service.store.get(flow.id)).error, null);
    await f.service.store.update(flow.id, record => { record.instances[0].state = 'running'; });
    assert.equal(events.length, 1); assert.equal(events[0].status, 'running');
    assert.equal(events[0].instances[0].state, 'running'); assert.equal(events[0].revision, flow.revision + 1);
    unsubscribe(); assert.equal(f.service.store.subscribers.size, initialSubscribers);
});

test('graph validation accepts cycles and rejects broken identity or legacy robot assignments', () => {
    const normalized = normalizeWorkflow(graph());
    assert.equal(normalized.tasks.length, 3);
    assert.deepEqual(normalized.edges[0], { ...edge('a', 'b'), sourcePort: 'right', targetPort: 'left' });
    assert.deepEqual(normalizeWorkflow({ ...graph(), edges: [{ ...edge('a', 'b'), sourcePort: 'left', targetPort: 'right' }] }).edges[0], { ...edge('a', 'b'), sourcePort: 'left', targetPort: 'right' });
    assert.throws(() => normalizeWorkflow({ ...graph(), edges: [{ ...edge('a', 'b'), sourcePort: 'top' }] }), /ports/);
    assert.throws(() => normalizeWorkflow({ ...graph(), entryTaskId: 'missing' }), /entryTaskId/);
    assert.throws(() => normalizeWorkflow({ ...graph(), edges: [edge('a', 'missing')] }), /endpoints/);
    assert.throws(() => normalizeWorkflow({ ...graph(), tasks: [task('a'), task('a')] }), /unique/);
    assert.throws(() => normalizeWorkflow({ ...graph(), members: [] }), /obsolete/);
});

test('branch parser tolerates aliases and formats but only authorizes outgoing edges', () => {
    for (const source of ['#nextEdgeId\na-b', '# nextNodePrompt\nOK\n# Edge\na-b', '# NEXTEDGE\r\n```\r\na-b\r\n```', '{"nextEdge":"a-b"}', '```json\n{"Edge":"a-b"}\n```']) assert.equal(parseRoute(source, graph(), 'a').nextEdgeId, 'a-b');
    for (const source of ['Done', '#Edge\nb-a', '{"Edge":"a-b","nextEdge":"a-c"}', '#Edge\nunknown']) assert.throws(() => parseRoute(source, graph(), 'a'));
});

test('a malformed phase response continues the same robot once and passes only the corrected result downstream', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const malformed = '# nextEdgeId\na-b\n# nextEdgeId\na-c';
    await f.finish(0, malformed);
    const retrying = await f.service.getFlow(flow.id);
    assert.equal(retrying.status, 'running');
    assert.equal(retrying.instances.length, 1);
    assert.equal(f.started.length, 1);
    assert.equal(f.resumed.length, 1);
    assert.equal(f.resumed[0].taskId, f.started[0].taskId);
    assert.equal(f.resumed[0].robot.id, f.started[0].robot.id);
    assert.match(f.resumed[0].prompt, /Conflicting nextEdgeId in line 3/);
    assert.match(f.resumed[0].prompt, /do not repeat tools/);
    assert.equal(retrying.instances[0].responseRetry.runtimeTaskId, f.started[0].taskId);
    const corrected = '# nextNodePrompt\nWork saved.\n# nextEdgeId\na-c';
    await f.finish(f.resumed[0].nextTaskId, corrected);
    assert.equal(f.started.length, 2);
    const input = JSON.parse(f.started[1].request.task);
    assert.equal(input.currentTaskId, 'c');
    assert.equal(input.previousFinalResponses[0].response, corrected);
    await f.finish(1);
    assert.equal((await f.service.getFlow(flow.id)).status, 'completed');
});

test('response correction allowance survives stored phase reload and manual continuation, but each loop visit gets its own', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    f.service.onRuntimeTaskEvent({ kind: 'state', taskId: f.started[0].taskId, state: 'running' });
    await f.finish(0, '# nextNodePrompt\nMissing route');
    const stored = f.service.database.db.prepare('SELECT record FROM task_instances WHERE id = ?').get(flow.instances[0].id);
    assert.ok(JSON.parse(stored.record).responseRetry);
    await f.finish(f.resumed[0].nextTaskId, '# nextEdgeId\nb-a');
    const failed = await f.service.getFlow(flow.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /nextEdgeId.*outgoing.*a-b, a-c/);
    assert.equal(f.resumed.length, 1);
    await f.service.resumeInstance(flow.id, failed.instances[0].id, 'Correct the response');
    const manual = (await f.service.getFlow(flow.id)).instances[0].runtimeTaskId;
    await f.finish(manual, 'Still invalid');
    assert.equal((await f.service.getFlow(flow.id)).status, 'failed');
    assert.equal(f.resumed.length, 2, 'manual continuation must not replenish the automatic allowance');
    await f.service.resumeInstance(flow.id, failed.instances[0].id, 'Select b');
    await f.finish((await f.service.getFlow(flow.id)).instances[0].runtimeTaskId, '# nextEdgeId\na-b');
    await f.finish(f.started.at(-1).taskId, 'Back to a');
    await f.finish(f.started.at(-1).taskId, 'Invalid on a new visit');
    assert.equal(f.resumed.length, 4, 'the new visit to a has its own single correction');
});

test('continuing a phase without a saved session dispatches it again with normal robot selection', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a')], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const instance = flow.instances[0];
    await f.service.store.update(flow.id, current => {
        current.status = 'failed';
        Object.assign(current.instances[0], {
            state: 'failed',
            startedAt: new Date().toISOString(),
            error: "ALA exited with 1: ENOENT: no such file or directory, open '/workspace/.roboteam/sessions/eab62ea8-60be-4978-a28d-d31c22976d55/config.json'",
            availabilityAttempts: [{ robotId: f.started[0].robot.id }],
        });
    });
    const resumed = await f.service.resumeInstance(flow.id, instance.id, 'Use the saved source');
    assert.equal(resumed.instances[0].id, instance.id);
    assert.equal(f.resumed.length, 0);
    assert.equal(f.started.length, 2);
    assert.notEqual(f.started[0].taskId, f.started[1].taskId);
    assert.match(f.started[1].request.task, /Use the saved source/);
});

test('runtime failures and errors outside response validation do not request response correction', async t => {
    for (const infrastructure of [false, true]) {
        const f = await fixture(t);
        await f.service.createWorkflow(graph());
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
        if (infrastructure) f.service._advance = async () => { throw new Error('Storage unavailable'); };
        await f.finish(0, '# nextEdgeId\na-c', infrastructure ? 'completed' : 'failed');
        assert.equal((await f.service.getFlow(flow.id)).status, 'failed');
        assert.equal(f.resumed.length, 0);
    }
});

test('a pinned policy change invalidates both decisions and rechecks without downgrading the objective', async t => {
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(() => {
        if (previous === undefined) delete process.env.INPUT_GUARD_ANALYSIS_ID;
        else process.env.INPUT_GUARD_ANALYSIS_ID = previous;
    });
    const scans = [];
    process.env.INPUT_GUARD_ANALYSIS_ID = 'a'.repeat(64);
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, request) => {
        if (request.action === 'describe') return describeScanPolicy({
            revision: 'technical-editorial-v1', analysisId: process.env.INPUT_GUARD_ANALYSIS_ID,
        });
        if (request.action !== 'prepare') return { ok: true };
        scans.push(request.contractVersion);
        return sealScanResult(request.identity, { state: 'review', findings: [
            { field: 'objective', state: 'review', reason: 'classification-uncertain' },
        ], pendingChecks: [] });
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'A new book', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const review = async () => (await f.service.getFlow(flow.id, { includeInputGuardContext: true })).inputGuardReview;
    const old = await review();
    assert.ok(old.reviewId);
    process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
    for (const decision of ['approve', 'reject']) {
        await assert.rejects(f.service.reviewInputGuard(flow.id, decision, 'admin', old.reviewId), { statusCode: 409 });
    }
    assert.equal((await review()).recheckRequired, true);
    await f.service.reviewInputGuard(flow.id, 'recheck', 'admin');
    const next = await review();
    assert.ok(next.reviewId && next.reviewId !== old.reviewId);
    assert.deepEqual(scans, [2, 2]);
    // An interruption can leave an approved review durable before dispatch resumes.
    await f.service.store.update(flow.id, current => { current.inputGuardReview.status = 'approved'; });
    process.env.INPUT_GUARD_ANALYSIS_ID = 'c'.repeat(64);
    await f.service.resumeFlow(flow.id);
    const retried = await review();
    assert.equal(retried.status, 'pending');
    assert.ok(retried.reviewId && retried.reviewId !== next.reviewId);
    assert.deepEqual(scans, [2, 2, 2]);
    delete process.env.INPUT_GUARD_ANALYSIS_ID;
    await f.service.reviewInputGuard(flow.id, 'recheck', 'admin');
    assert.equal((await f.service.store.get(flow.id)).status, 'paused');
    assert.deepEqual(scans, [2, 2, 2]);
    assert.equal(f.started.length, 0);
});

test('a failure to start response correction fails the phase without a second automatic attempt', async t => {
    const f = await fixture(t);
    const released = [];
    f.service.runtimeManager.releaseWorkflowSession = id => released.push(id);
    const workflow = graph();
    workflow.tasks[0].executionType = 'browser';
    await f.service.createWorkflow(workflow);
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    f.service.runtimeManager.resumeTask = async () => { throw new Error('Native session unavailable'); };
    await f.finish(0, 'Invalid response');
    const failed = await f.service.getFlow(flow.id);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.instances[0].responseRetry);
    assert.match(failed.error, /response correction could not start: Native session unavailable/);
    assert.ok(released.includes(f.started[0].taskId));
    assert.equal(f.service.bindings.size, 0);
});

test('pause during response correction prevents a late corrected answer from advancing', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    await f.finish(0, 'Invalid response');
    const continuation = f.resumed[0].nextTaskId;
    await f.service.pauseFlow(flow.id);
    assert.ok(f.stopped.includes(continuation));
    await f.finish(continuation, '# nextEdgeId\na-c');
    assert.equal((await f.service.getFlow(flow.id)).status, 'paused');
    assert.equal(f.started.length, 1);
    assert.equal(f.resumed.length, 1);
});

test('a corrected creator response creates its child only after the whole plan is valid', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Delegate', entryTaskId: 'creator',
        tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' },
            { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const flow = await f.service.startFlow({ workflowTypeId: 'parent', folder: f.root, objective: 'Work' });
    const plan = '# nextEdgeId\ndelegate\n# workflow\ndefault\n# executionType\nterminal\n# prompt\nDo the work';
    await f.finish(0, plan);
    assert.equal(f.started.length, 1);
    assert.match(f.resumed[0].prompt, /afterWorkflowsEdgeId must leave Run workflows; choose one of: after/);
    assert.ok(!(await f.service.listFlows()).some(child => child.parentFlowId === flow.id));
    await f.finish(f.resumed[0].nextTaskId, '# afterWorkflowsEdgeId\nafter\n' + plan);
    assert.equal((await f.service.listFlows()).filter(child => child.parentFlowId === flow.id).length, 1);
    assert.equal(f.started.length, 2);
});
test('workflow defaults reuse saved requirements, descriptions or task prompts without inventing generic work', () => {
    assert.equal(normalizeWorkflow({ ...graph(), defaultObjective: 'Original request', description: 'Short summary' }).defaultObjective, 'Original request');
    assert.equal(normalizeWorkflow({ ...graph(), description: 'Write a report' }).defaultObjective, 'Write a report');
    assert.match(normalizeWorkflow({ ...graph(), description: '' }).defaultObjective, /a\nExecute a/);
    for (const id of ['default', 'code-development']) assert.equal(workflowDefaultObjective({ id, description: 'Generic description', defaultObjective: 'Not a real request' }), '');
    assert.equal(workflowDefaultObjective({ id: 'large', tasks: [{ name: 'Work', prompt: 'x'.repeat(32769) }] }), '');
    assert.throws(() => resolveWorkflowObjective({ id: 'default' }), /explicit objective/);
    assert.throws(() => normalizeWorkflow({ ...graph(), defaultObjective: 4 }), /must be text/);
    assert.throws(() => normalizeWorkflow({ ...graph(), defaultObjective: 'x'.repeat(32769) }), /32768/);
});
test('derived objectives are not written to workflow files; new runs capture defaults and explicit overrides separately', async t => {
    const f = await fixture(t);
    const saved = await f.service.createWorkflow({ ...graph(), description: 'Write the saved report' });
    assert.equal((await f.service.registry.get(saved.id)).defaultObjective, 'Write the saved report');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'old', `${saved.id}.json`), 'utf8')).defaultObjective, undefined);
    const inherited = await f.service.startFlow({ workflowTypeId: saved.id });
    assert.equal(inherited.objective, 'Write the saved report'); assert.equal(JSON.parse(f.started[0].request.task).objective, inherited.objective);
    const explicit = await f.service.startFlow({ workflowTypeId: saved.id, objective: 'Different work' });
    assert.equal(explicit.objective, 'Different work');
    const current = await f.service.registry.get(saved.id);
    await f.service.updateWorkflow(saved.id, { ...current, description: 'Write the updated report' });
    assert.equal((await f.service.registry.get(saved.id)).defaultObjective, 'Write the updated report');
    assert.equal((await f.service.getFlow(inherited.id)).objective, 'Write the saved report');
    await assert.rejects(f.service.startFlow({ workflowTypeId: 'default', executionType: 'terminal' }), /explicit objective/);
    await assert.rejects(f.service.startFlow({ workflowTypeId: 'code-development' }), /explicit objective/);
});
test('captured generation requirements survive ordinary saves and default resolution uses the same fresh graph as its run snapshot', async t => {
    const f = await fixture(t);
    const saved = await f.service.createWorkflow({ ...graph(), description: 'Summary', defaultObjective: 'Original detailed requirements' });
    const { defaultObjective, ...oldClient } = saved;
    await f.service.updateWorkflow(saved.id, { ...oldClient, name: 'Renamed' });
    assert.equal((await f.service.registry.get(saved.id)).defaultObjective, defaultObjective);
    const create = f.service.store.createFromWorkflow.bind(f.service.store);
    f.service.store.createFromWorkflow = async (...args) => {
        const current = await f.service.registry.get(saved.id);
        await f.service.updateWorkflow(saved.id, { ...current, defaultObjective: 'Requirements updated before capture' });
        return create(...args);
    };
    const run = await f.service.startFlow({ workflowTypeId: saved.id });
    assert.equal(run.objective, 'Requirements updated before capture'); assert.equal(run.graph.defaultObjective, run.objective);
});

test('cycles create distinct tasks, preserve only final response history and branch prompts', async t => {
    const f = await fixture(t); await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    assert.match(f.started[0].request.systemPrompt, /Current node: a/);
    f.service.onRuntimeTaskEvent({ kind: 'progress', taskId: f.started[0].taskId, chunk: 'SECRET INTERMEDIATE' });
    await f.finish(0, '#nextNodePrompt\nRevise\n#nextEdgeId\na-b');
    assert.equal(f.started[1].request.systemPrompt, '');
    const input = JSON.parse(f.started[1].request.task);
    assert.equal(input.previousFinalResponses[0].response, '#nextNodePrompt\nRevise\n#nextEdgeId\na-b');
    assert.ok(!f.started[1].request.task.includes('SECRET INTERMEDIATE'));
    await f.finish(1, 'Revised');
    assert.notEqual(f.started[2].taskId, f.started[0].taskId);
    await f.finish(2, '{"Edge":"a-c"}'); await f.finish(3, 'Accepted');
    const completed = await f.service.getFlow(flow.id);
    assert.equal(completed.status, 'completed'); assert.equal(completed.result, 'Accepted');
    assert.deepEqual(completed.instances.map(instance => instance.taskId), ['a', 'b', 'a', 'c']);
    const tables = f.service.database.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name).sort();
    assert.deepEqual(tables, ['task_instances', 'workflow_input_guard_disabled', 'workflow_runs', 'workflow_schedules']);
    const stored = f.service.database.db.prepare('SELECT record FROM task_instances').all().map(row => row.record).join();
    assert.ok(!stored.includes('Revised')); assert.ok(!stored.includes('SECRET INTERMEDIATE'));
});

test('routing keeps the original response for debugging and passes only technical context to the next task', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const payload = '# nextEdgeId\na-b';
    const result = humanReport('The input validation needs a fix.') + '\n\n' + payload;
    await f.finish(0, result);
    const input = JSON.parse(f.started[1].request.task);
    assert.equal(input.previousFinalResponses[0].response, payload);
    assert.ok(!Object.hasOwn(input.previousFinalResponses[0], 'humanReport'));
    assert.ok(!f.started[1].request.task.includes('The input validation needs a fix.'));
    assert.equal(await f.service.store.readOutput(flow.id, flow.instances[0].id, 'result'), result);
    assert.equal((await f.service.getFlow(flow.id)).instances[0].finalResponse, result);
    await f.finish(1, humanReport('User-only fix report.') + '\n# nextNodePrompt\nFixed the missing validation.');
    assert.equal(JSON.parse(f.started[2].request.task).previousFinalResponses[1].response, '# nextNodePrompt\nFixed the missing validation.');
});

test('zero and one outgoing edge never require route output; repeated completion does not launch twice', async t => {
    const f = await fixture(t); await f.service.createWorkflow({ ...graph(), edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    assert.equal(f.started[0].request.systemPrompt, '');
    await f.finish(0, 'plain response'); await f.finish(0, 'duplicate');
    assert.equal(f.started.length, 2); await f.finish(1);
    assert.equal((await f.service.getFlow(flow.id)).status, 'completed');
});

test('invalid route fails after one correction without dispatch; stop prevents late completion', async t => {
    const f = await fixture(t); await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0, '#Edge\nb-a');
    assert.equal((await f.service.getFlow(flow.id)).status, 'running');
    await f.finish(f.resumed[0].nextTaskId, '#Edge\nb-a');
    assert.equal((await f.service.getFlow(flow.id)).status, 'failed'); assert.equal(f.started.length, 1);
    const second = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.pauseFlow(second.id); await f.finish(1, '#Edge\na-b');
    assert.equal((await f.service.getFlow(second.id)).status, 'paused'); assert.equal(f.started.length, 2);
});

test('pausing a single phase cancels its runtime task and pauses the whole flow', async t => {
    const f = await fixture(t); await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const instanceId = flow.instances[0].id;
    const paused = await f.service.pauseInstance(flow.id, instanceId);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.instances[0].state, 'paused');
    assert.deepEqual(f.stopped, [f.started[0].taskId]);
    assert.equal((await f.service.getFlow(flow.id)).status, 'paused');
    await assert.rejects(() => f.service.pauseInstance(flow.id, 'inv_000000000000000000000000'), { statusCode: 404 });
});

test('default requires an execution mode and always uses the default robot', async t => {
    const f = await fixture(t);
    await assert.rejects(() => f.service.startFlow({ workflowTypeId: 'default', objective: 'Work' }), /executionType/);
    for (const mode of ['terminal', 'desktop', 'browser']) {
        const flow = await f.service.startFlow({ workflowTypeId: 'default', objective: 'Work', executionType: mode });
        const started = f.started.at(-1); assert.equal(started.robot.name, 'default'); assert.equal(started.type, mode === 'terminal' ? 'simple' : mode); assert.equal(started.request.systemPrompt, '');
        await f.finish(f.started.length - 1); assert.equal((await f.service.getFlow(flow.id)).status, 'completed');
    }
    await f.service.createWorkflow(graph());
    await assert.rejects(() => f.service.startFlow({ workflowTypeId: 'example', objective: 'Work', executionType: 'terminal' }), /executionType/);
});

test('coverage requires all enabled skillsets on one robot and is not persisted', async t => {
    const f = await fixture(t);
    const source = '/workspace/skills';
    const repo = { name: 'local', source, skills: [{ name: 'one' }, { name: 'two' }], definitions: [{ name: 'S1', skills: ['one'] }, { name: 'S2', skills: ['two'] }] };
    f.robots[0].skillsets = [{ ...repo, active: ['one'] }];
    f.robots[1].skillsets = [{ ...repo, active: ['two'] }];
    const definition = { ...graph(), tasks: [task('a', { skillsets: ['local/S1', 'local/S2'] })], edges: [] };
    assert.equal(coverage(definition, f.robots).warning, true);
    await f.service.createWorkflow(definition);
    const failed = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' }); assert.equal(failed.status, 'failed');
    f.robots[1].skillsets = [repo];
    assert.equal((await f.service.listWorkflows()).find(graph => graph.id === 'example').coverage.warning, false);
    assert.ok(!JSON.stringify(await f.service.registry.get('example')).includes('coverage'));
});

test('Can run requires all workflow tasks on the same robot and shares the restricted-launch rules', async t => {
    const f = await fixture(t);
    const repository = { name: 'local', source: '/workspace/skills', skills: [{ name: 'one' }, { name: 'two' }],
        definitions: [{ name: 'S1', skills: ['one'] }, { name: 'S2', skills: ['two'] }] };
    f.robots[0].skillsets = [{ ...repository, active: ['one'] }];
    f.robots[1].skillsets = [{ ...repository, active: ['two'] }];
    const definition = { ...graph(), tasks: [task('a', { skillsets: ['local/S1'] }), task('b', { skillsets: ['local/S2'] })], edges: [edge('a', 'b')] };
    await f.service.createWorkflow(definition);
    let listed = (await f.service.listWorkflows()).find(item => item.id === 'example');
    assert.equal(listed.coverage.warning, false, 'different robots can cover separate tasks');
    assert.deepEqual(listed.compatibleRobotIds, [], 'Can run requires the entire workflow');
    f.robots[1].skillsets = [repository];
    listed = (await f.service.listWorkflows()).find(item => item.id === 'example');
    assert.deepEqual(listed.compatibleRobotIds, ['worker-id']);
    await f.service.assertRestrictedRobot(definition, 'terminal', 'worker-id');
    await assert.rejects(f.service.assertRestrictedRobot(definition, 'terminal', 'default-id'), /can only use that robot/);
    assert.equal((await f.service.registry.get('example')).compatibleRobotIds, undefined);
});

test('Can run respects GUI backends and default-only workflows but ignores busy and login state', () => {
    const robot = { id: 'worker-id', name: 'worker', codingAgents: ['pi'], codingAgentLogins: {}, run: { state: 'running' } };
    const definition = { ...graph(), tasks: [task('a'), { id: 'managed', kind: 'run-workflows' }] };
    assert.equal(canRunWorkflow(robot, definition), true);
    definition.tasks[0].executionType = 'browser';
    assert.equal(canRunWorkflow(robot, definition), false);
    robot.codingAgents = ['opencode'];
    assert.equal(canRunWorkflow(robot, definition), true);
    definition.kind = 'default';
    assert.equal(canRunWorkflow(robot, definition), false);
    robot.name = 'default'; robot.codingAgents = ['pi'];
    assert.equal(canRunWorkflow(robot, definition), true, 'default workflow filter uses its default terminal execution');
    assert.equal(canRunWorkflow(robot, definition, 'desktop'), false);
});

test('run snapshots survive editing and deleting their workflow', async t => {
    const f = await fixture(t); const saved = await f.service.createWorkflow({ ...graph(), edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.updateWorkflow('example', { ...saved, name: 'Changed', tasks: [...saved.tasks].reverse() });
    const reordered = await f.service.registry.get('example');
    assert.deepEqual(reordered.tasks.map(task => task.id), ['c', 'b', 'a']);
    const nextFlow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'New run' });
    assert.deepEqual(nextFlow.graph.tasks.map(task => task.id), ['c', 'b', 'a']);
    assert.equal(nextFlow.instances[0].taskId, 'a');
    assert.deepEqual((await f.service.getFlow(flow.id)).graph.tasks.map(task => task.id), ['a', 'b', 'c']);
    await assert.rejects(() => f.service.updateWorkflow('example', saved), /changed/);
    await f.service.deleteWorkflow('example'); await f.finish(0, 'Done');
    assert.equal((await f.service.getFlow(flow.id)).graph.name, 'Example');
    assert.deepEqual((await f.service.getFlow(flow.id)).graph.tasks.map(task => task.id), ['a', 'b', 'c']);
});

test('browser tasks record the live GUI session URL on their instance', async t => {
    const f = await fixture(t); await f.service.createWorkflow({ ...graph(), tasks: [task('a', { executionType: 'browser' })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const instance = (await f.service.getFlow(flow.id)).instances[0];
    assert.equal(instance.sessionUrl, `/api/robots/${f.started[0].robot.id}/session/`);
});

test('GUI selection prefers idle matching robots and queues when all are busy', async t => {    const f = await fixture(t, { guiBusy: id => id === 'worker-id' });
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { executionType: 'browser' })], edges: [] });
    await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' }); assert.equal(f.started[0].robot.name, 'default');
    f.service.runtimeManager.guiBusy = () => true;
    await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' }); assert.equal(f.started[1].robot.name, 'worker');
});

test('generation uses supplied system instructions and returns a validated unsaved graph', async t => {
    const f = await fixture(t);
    const pending = f.service.generateWorkflow({ description: 'Make a graph' });
    while (!f.started.length) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.started[0].robot.name, 'default'); assert.equal(f.started[0].type, 'simple'); assert.match(f.started[0].request.systemPrompt, /workflow planner/);
    await f.finish(0, JSON.stringify(graph())); const generated = await pending;
    assert.equal(generated.graph.defaultObjective, 'Make a graph');
    assert.equal(generated.graph.entryTaskId, 'a'); assert.equal(await f.service.registry.get('example'), null);
});

test('both generation entrypoints accept Markdown graphs and reject invalid Markdown drafts', async t => {
    const f = await fixture(t);
    const source = humanReport('Created a draft for review.') + '\n\n# name\nMarkdown draft\n# entryTaskId\none\n# task\none\n# name\nWork\n# executionType\nterminal\n# skillsets\n# allowsHumanInput\ntrue\n# prompt\n~~~~text\nImplement "quotes" without escaping.\n# task\nThis is literal prompt text.\n~~~~';
    for (const browser of [false, true]) {
        for (const invalid of [false, true]) {
            const index = f.started.length;
            const output = invalid ? source.replace('# skillsets\n', '# skillsets\n- unknown\n') : source;
            const pending = browser ? await f.service.startGeneration({ description: 'Draft' }) : f.service.generateWorkflow({ description: 'Draft' });
            const rejected = !browser && invalid ? assert.rejects(pending, /unknown skillset/) : null;
            while (f.started.length === index) await new Promise(resolve => setImmediate(resolve));
            assert.match(f.started[index].request.systemPrompt, /structured Markdown graph/);
            await f.finish(index, output);
            if (rejected) { await rejected; continue; }
            if (browser) while (f.service.generationTasks.get(pending.id).status === 'running') await new Promise(resolve => setImmediate(resolve));
            const result = browser ? f.service.generationInfo(pending.id) : await pending;
            if (invalid) {
                assert.equal(result.status, 'failed'); assert.match(result.error, /unknown skillset/);
            } else {
                assert.equal(result.graph.tasks[0].allowsHumanInput, true);
                assert.equal(result.graph.tasks[0].prompt, 'Implement "quotes" without escaping.\n# task\nThis is literal prompt text.');
                assert.deepEqual(result.graph.edges, []);
            }
        }
    }
    assert.equal(await f.service.registry.get('markdown-draft'), null);
});

test('Markdown child plans run in order, pass prior results and follow the saved continuation once', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    const firstPrompt = 'Implement "quoted" inputs.\n# workflow\nLiteral example.';
    const payload = `# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n##Workflow\ndefault\n# executionType\nterminal\n# prompt\n~~~~text\n${firstPrompt}\n~~~~\n# workflow\nchild\n# prompt\nVerify the implementation.`;
    const response = humanReport('Implement, then verify the change.') + '\n\n' + payload;
    await f.finish(0, response);
    const creator = (await f.service.getFlow(parent.id)).instances[0];
    assert.equal(creator.childFlowIds.length, 2);
    const [first, second] = creator.childFlowIds;
    assert.equal((await f.service.getFlow(first)).objective, firstPrompt);
    assert.equal((await f.service.getFlow(second)).status, 'pending');
    assert.equal(f.started.length, 2);
    await f.finish(0, response);
    assert.equal(f.started.length, 2);
    const implementation = humanReport('User-only implementation report.') + '\n# nextNodePrompt\nImplemented "quotes".';
    await f.finish(1, implementation);
    assert.equal(f.started.length, 3);
    assert.equal(JSON.parse(f.started[2].request.task).previousSubflowFinalResponse, '# nextNodePrompt\nImplemented "quotes".');
    await f.finish(2, humanReport('User-only verification report.') + '\n# nextNodePrompt\nVerified');
    assert.equal(f.started.length, 4);
    assert.equal(JSON.parse(f.started[3].request.task).currentTaskId, 'end');
    const previous = JSON.parse(f.started[3].request.task).previousFinalResponses;
    assert.equal(previous[0].response, payload);
    assert.ok(!Object.hasOwn(previous[0], 'humanReport'));
    assert.ok(!f.started[2].request.task.includes('User-only'));
    assert.ok(!f.started[3].request.task.includes('User-only'));
    assert.ok(!f.started[3].request.task.includes('Implement, then verify the change.'));
    assert.deepEqual(JSON.parse(previous[1].response).map(child => child.result), ['# nextNodePrompt\nImplemented "quotes".', '# nextNodePrompt\nVerified']);
    assert.equal((await f.service.getFlow(first)).result, implementation);
    await f.finish(3, 'Done');
    assert.equal((await f.service.getFlow(parent.id)).status, 'completed');
});

test('a delegated workflow runs its declared input provider before dispatching its robot', async t => {
    let response = { state: 'unavailable' };
    const calls = [];
    const f = await fixture(t, { inputGuardCall: async (...args) => {
        calls.push(args);
        return response;
    } });
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one',
        tasks: [task('one')], edges: [], inputGuardInput: { agent: 'inputAgent', queue: 'child' } });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator',
        tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    await f.finish(0, '# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nchild\n# prompt\nProcess the verified input.');
    const [childId] = (await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    const waiting = await f.service.getFlow(childId);
    assert.equal(waiting.status, 'paused');
    assert.equal(waiting.instances[0].taskId, waiting.graph.entryTaskId);
    assert.equal(waiting.graph.tasks[0].kind, 'inputGuard');
    const expectedCall = ['inputAgent', 'workflow_intake_admit', { workflowId: 'child', queue: 'child', inspect: true }];
    assert.deepEqual(calls, [expectedCall]);
    assert.equal(f.started.length, 1);
    response = { state: 'passed' };
    await f.service.resumeFlow(childId);
    assert.deepEqual(calls, [expectedCall, expectedCall]);
    assert.equal((await f.service.getFlow(childId)).instances[0].state, 'completed');
    assert.equal(JSON.parse(f.started[1].request.task).currentTaskId, 'one');
});

test('invalid Markdown delegation never creates or starts a partial child group', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const prefix = '# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n';
    const child = '# workflow\nchild\n# prompt\nWork\n';
    const invalid = [
        prefix, prefix + '# workflow\nchild', prefix + '# workflow\nchild\n# prompt\n',
        prefix + child + '# workflow\nmissing\n# prompt\nSecond',
        prefix + child + '# workflow\nparent\n# prompt\nRecursive',
        prefix + '# workflow\ndefault\n# prompt\nMissing mode',
        prefix + child + '# executionType\nterminal', prefix + child.repeat(101),
        prefix.replace('after\n', 'delegate\n') + child,
        prefix + '# workflow\nchild\n# prompt\n' + 'x'.repeat(32769),
        prefix + child + '# nextEdgeId\nother',
    ];
    for (const source of invalid) {
        const index = f.started.length;
        const resumes = f.resumed.length;
        const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
        await f.finish(index, source);
        assert.ok(!(await f.service.listFlows()).some(flow => flow.parentFlowId === parent.id));
        if (f.resumed.length > resumes) await f.finish(f.resumed.at(-1).nextTaskId, source);
        assert.equal((await f.service.getFlow(parent.id)).status, 'failed');
        assert.equal(f.started.length, index + 1);
        assert.ok(!(await f.service.listFlows()).some(flow => flow.parentFlowId === parent.id));
    }
});

test('a creator that writes its handoff twice starts its one child and forwards both handoffs', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    const payload = '# nextNodePrompt\nClaimed item one.\n# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nchild\n# prompt\nProcess item one.\n# nextNodePrompt\nThe child is dispatched for item one.';
    await f.finish(0, humanReport('Claimed one item.') + '\n\n' + payload);
    const current = await f.service.getFlow(parent.id);
    assert.equal(current.status, 'running');
    assert.equal(current.instances[0].childFlowIds.length, 1);
    assert.equal((await f.service.getFlow(current.instances[0].childFlowIds[0])).objective, 'Process item one.');
    await f.finish(1, '# nextNodePrompt\nProcessed');
    assert.equal(JSON.parse(f.started[2].request.task).previousFinalResponses[0].response, payload);
});

test('a creator can choose an ordinary Markdown route without child fields', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { creator: true }), task('b'), task('c')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0, '# nextNodePrompt\nReady\n##NEXT_EDGE_ID\na-c');
    assert.equal(f.started.length, 2);
    assert.equal(JSON.parse(f.started[1].request.task).currentTaskId, 'c');
    await f.finish(1, 'Done');
    assert.equal((await f.service.getFlow(flow.id)).status, 'completed');
});

test('restart pauses unfinished runs without replay and keeps saved workflow files', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.close();
    await f.service.initialize();
    const recovered = await f.service.getFlow(flow.id);
    assert.equal(recovered.status, 'paused'); assert.equal(recovered.instances[0].state, 'paused');
    assert.equal(recovered.instances[0].systemRecovery, true);
    assert.equal(f.started.length, 1);
    assert.deepEqual((await f.service.registry.list()).map(workflow => workflow.id).sort(), ['code-development', 'default', 'example']);
});

test('restart recovery resumes only system-interrupted phases and does not repeat completed work', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0, 'First phase complete');
    // The second phase reached a native execution before the service stopped.
    await f.service.store.update(flow.id, current => { current.instances[1].startedAt = new Date().toISOString(); });
    const manual = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Manual pause' });
    await f.service.pauseFlow(manual.id);
    await f.service.close(); await f.service.initialize();
    await f.service.recoverInterruptedFlows();
    await f.service.recoverInterruptedFlows();
    const restored = await f.service.getFlow(flow.id);
    assert.equal(restored.status, 'running');
    assert.equal(restored.instances[0].state, 'completed');
    assert.equal(restored.instances[1].systemRecovery, undefined);
    assert.equal(f.resumed.length, 1);
    assert.equal(f.resumed[0].taskId, f.started[1].taskId);
    assert.equal((await f.service.getFlow(manual.id)).status, 'paused');
});

test('RoboWork interruption resumes the same phase while a bare 130 pause waits for the user', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.store.update(flow.id, current => { current.instances[0].startedAt = new Date().toISOString(); });
    const old = f.started[0].taskId;
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: old, state: 'paused', systemInterruption: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal((await f.service.getFlow(flow.id)).instances[0].systemRecovery, true);
    f.service.startRecovery();
    const deadline = Date.now() + 3000;
    while (!f.resumed.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.resumed.length, 1);
    assert.equal((await f.service.getFlow(flow.id)).status, 'running');
    // A terminal from the previous attempt cannot pause the replacement.
    await f.finish(old, '', 'paused');
    assert.equal((await f.service.getFlow(flow.id)).status, 'running');
    await f.finish(f.resumed[0].nextTaskId, '', 'paused');
    await f.service.recoverInterruptedFlows();
    assert.equal(f.resumed.length, 1);
    assert.equal((await f.service.getFlow(flow.id)).status, 'paused');
});

test('automatic continuation waits for the old observer and retries admission after an outage', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.store.update(flow.id, current => {
        Object.assign(current.instances[0], { state: 'paused', systemRecovery: true, startedAt: new Date().toISOString() });
        current.status = 'paused';
    });
    f.service.runtimeManager.taskStatus = () => ({ state: 'running' });
    await f.service.recoverInterruptedFlows(); assert.equal(f.resumed.length, 0);
    f.service.runtimeManager.taskStatus = () => ({ state: 'paused' });
    const resume = f.service.runtimeManager.resumeTask;
    f.service.runtimeManager.resumeTask = () => { throw new Error('RoboWork unavailable'); };
    await f.service.recoverInterruptedFlows();
    assert.equal((await f.service.getFlow(flow.id)).instances[0].systemRecovery, true);
    f.service.runtimeManager.resumeTask = resume;
    await f.service.recoverInterruptedFlows();
    assert.equal(f.resumed.length, 1);
    assert.equal((await f.service.getFlow(flow.id)).status, 'running');
});

test('manual pause cancels pending automatic recovery, including after another restart', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.close(); await f.service.initialize();
    await f.service.pauseFlow(flow.id);
    await f.service.close(); await f.service.initialize();
    await f.service.recoverInterruptedFlows();
    assert.equal(f.resumed.length, 0); assert.equal(f.started.length, 1);
    assert.equal((await f.service.getFlow(flow.id)).instances[0].systemRecovery, undefined);
});

test('restart resumes an interrupted child and its parent without launching the pending next child', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child work', entryTaskId: 'work', tasks: [task('work')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent work', entryTaskId: 'creator',
        tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' },
            { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    await f.finish(0, '# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nchild\n# prompt\nOne\n# workflow\nchild\n# prompt\nTwo');
    const [one, two] = (await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    await f.service.store.update(one, current => { current.instances[0].startedAt = new Date().toISOString(); });
    await f.service.close(); await f.service.initialize();
    await f.service.recoverInterruptedFlows();
    assert.equal((await f.service.getFlow(one)).status, 'running');
    assert.equal((await f.service.getFlow(two)).status, 'pending');
    assert.equal((await f.service.getFlow(parent.id)).status, 'running');
    assert.equal(f.resumed.length, 1); assert.equal(f.started.length, 2);
    // A real user pause still blocks the sequence through another restart.
    await f.service.pauseFlow(one);
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.close(); await f.service.initialize(); await f.service.recoverInterruptedFlows();
    assert.equal((await f.service.getFlow(parent.id)).status, 'paused');
    assert.equal((await f.service.getFlow(two)).status, 'pending');
    assert.equal(f.resumed.length, 1);
});

test('generation rejects malformed and unknown skillset output and cancellation stops only its runtime task', async t => {
    const f = await fixture(t);
    for (const output of ['not a graph', JSON.stringify({ ...graph(), tasks: [task('a', { skillsets: ['unknown'] })], edges: [] })]) {
        const index = f.started.length;
        const pending = f.service.generateWorkflow({ description: 'Make a graph' });
        const rejected = assert.rejects(pending);
        while (f.started.length === index) await new Promise(resolve => setImmediate(resolve));
        await f.finish(index, output); await rejected;
    }
    const control = new AbortController();
    const pending = f.service.generateWorkflow({ description: 'Make a graph' }, { signal: control.signal });
    const rejected = assert.rejects(pending, /cancelled/);
    while (f.started.length < 3) await new Promise(resolve => setImmediate(resolve));
    control.abort(); await rejected;
    assert.deepEqual(f.stopped, [f.started[2].taskId]);
    assert.equal(f.service.generations.size, 0); assert.equal(await f.service.registry.get('example'), null);
});

test('unreachable uncovered nodes warn but do not prevent successful execution', async t => {
    const f = await fixture(t);
    const saved = await f.service.createWorkflow({ ...graph(), tasks: [task('a'), task('b', { skillsets: ['missing/set'] })], edges: [] });
    assert.equal(saved.coverage.warning, true);
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0); assert.equal((await f.service.getFlow(flow.id)).status, 'completed');
    assert.equal(f.started.length, 1);
});

test('generation without a project uses managed scratch and the visit cap is configurable', async t => {
    const f = await fixture(t, { maxVisits: 1 });
    f.service.runtimeManager.resolveCwd = async value => { assert.ok(path.isAbsolute(value), 'runtime needs an explicit cwd'); return value; };
    const pending = f.service.generateWorkflow({ description: 'Draft' });
    while (!f.started.length) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.started[0].request.cwd, path.join(f.root, '.roboteam', 'roboflow-generation'));
    await f.finish(0, JSON.stringify(graph())); await pending;
    await f.service.createWorkflow({ ...graph(), edges: [edge('a', 'a')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work', folder: f.root });
    await f.finish(1, 'Again');
    assert.equal(f.started.length, 2); assert.match((await f.service.getFlow(flow.id)).error, /maximum task visits/);
});

test('global discovery includes unregistered skill repositories and prepares remote sources via Ploinky', async t => {
    const { discoverWorkflowSkillsets } = await import('../server/roboflow/skill-matching.mjs');
    const f = await fixture(t);
    const source = path.join(f.root, 'skills-repo'); await fs.mkdir(path.join(source, 'skills', 'review'), { recursive: true });
    await fs.writeFile(path.join(source, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review code.\n---\nReview it.');
    await fs.writeFile(path.join(source, 'skillsets.md'), '# Review set\n## Description\nReview changes.\n## Skills\n- review\n');
    const prepared = [];
    const catalog = await discoverWorkflowSkillsets({
        listRepositories: async () => [{ name: 'skills-repo', source: 'https://example.com/skills.git', origin: 'remote', kind: 'skills', skills: [], skillsets: [] }],
        prepareRepository: async input => { prepared.push(input); return [{ name: 'skills-repo', source, origin: 'workspace', kind: 'skills', skills: ['review'], skillsets: [{ name: 'Review set', description: 'Review', skills: ['review'] }] }]; }
    });
    assert.equal(prepared.length, 1); assert.deepEqual(catalog.diagnostics, []);
    assert.ok(catalog.skillsets.some(set => set.id === 'skills-repo/Review set'));
    assert.equal(coverage({ tasks: [task('a', { skillsets: ['skills-repo/Review set'] })] }, f.robots).warning, true);
});

test('workflow skillset discovery uses what Ploinky lists, identified by repository name', async t => {
    const { discoverWorkflowSkillsets } = await import('../server/roboflow/skill-matching.mjs');
    const catalog = await discoverWorkflowSkillsets({
        listRepositories: async () => [
            { name: 'project', source: '/workspace/project', origin: 'workspace', kind: 'skills', skills: ['review'], skillsets: [], warnings: [] },
            { name: 'mixed-repo', source: '/workspace/mixed', origin: 'workspace', kind: 'mixed', skills: ['review'], skillsets: [], warnings: ['Invalid skillsets.md: bad'] },
            { name: 'sets', source: '/workspace/sets', origin: 'workspace', kind: 'skills', skills: ['x'], skillsets: [{ name: 'My set', description: 'Set', skills: ['x'] }] },
            { name: 'agent-repo', source: '/workspace/agents', origin: 'workspace', kind: 'agents' },
        ],
    });
    assert.deepEqual(catalog.diagnostics, [{ repository: 'mixed-repo', message: 'Invalid skillsets.md: bad' }]);
    const ids = catalog.skillsets.filter(set => set.repositoryName !== 'copilot').map(set => [set.id, set.kind, set.repositoryKind]);
    assert.deepEqual(ids, [['project/review', 'skill', 'skills'], ['mixed-repo/review', 'skill', 'mixed'], ['sets/My set', 'skillset', 'skills'], ['sets/x', 'skill', 'skills']]);
    assert.ok(catalog.skillsets.some(set => set.id === 'copilot/copilot' && set.repositoryKind === 'builtin'));
    const robot = { id: 'worker', name: 'worker', skillsets: [{ name: 'mixed-repo', source: '/workspace/mixed/skills',
        skills: [{ name: 'review', description: 'Review code.', directory: 'review' }], definitions: [] }] };
    assert.equal(matchRobot(robot, { skillsets: ['mixed-repo/review'] }), true);
});

test('a partial set does not match a robot, and neither does a disabled skill', () => {
    const repo = { name: 'sets', source: '/workspace/sets', active: ['x'], skills: [{ name: 'x' }, { name: 'y' }], definitions: [{ name: 'Both', skills: ['x', 'y'] }, { name: 'Only x', skills: ['x'] }] };
    const robot = { id: 'worker', name: 'worker', skillsets: [repo] };
    assert.equal(matchRobot(robot, { skillsets: ['sets/Only x'] }), true);
    assert.equal(matchRobot(robot, { skillsets: ['sets/Both'] }), false);
    assert.equal(matchRobot(robot, { skillsets: ['sets/x'] }), true);
    assert.equal(matchRobot(robot, { skillsets: ['sets/y'] }), false);
    const plain = { id: 'plain', name: 'plain', skillsets: [{ name: 'local', source: '/workspace/local', active: ['one'], skills: [{ name: 'one' }, { name: 'two' }], definitions: [] }] };
    assert.equal(matchRobot(plain, { skillsets: ['local/one'] }), true);
    assert.equal(matchRobot(plain, { skillsets: ['local/two'] }), false);
});

test('repositories without declared skillsets match and mount individual skills', () => {
    const source = '/workspace/skills';
    const repo = { name: 'local', source, skills: [{ name: 'one', description: 'One' }], definitions: [] };
    const skillId = 'local/one';
    const worker = { id: 'worker-id', name: 'worker', skillsets: [repo] };
    assert.deepEqual(robotSelections(worker), [{ id: skillId, kind: 'skill', selector: 'local/one', name: 'one',
        description: 'One', repositoryId: 'local', repositoryName: 'local' }]);
    assert.equal(matchRobot(worker, { skillsets: [skillId] }), true);
    assert.equal(matchRobot({ id: 'other-id', name: 'other', skillsets: [] }, { skillsets: [skillId] }), false);
    assert.equal(robotSelections({ id: 'default-id', name: 'default', skillsets: [repo] }).some(item => item.id === skillId), true);
});

test('repositories with declared skillsets also expose their individual skills', () => {
    const repo = { name: 'sets', source: '/workspace/sets', skills: [{ name: 'x' }, { name: 'y' }], definitions: [{ name: 'S', skills: ['x'] }] };
    const selections = robotSelections({ id: 'worker-id', name: 'worker', skillsets: [repo] });
    assert.deepEqual(selections.map(item => item.selector), ['sets/S', 'sets/x', 'sets/y']);
    assert.deepEqual(selections.map(item => item.kind), ['skillset', 'skill', 'skill']);
});

test('workflow task selections map skillsets and individual skills to robot selectors', async t => {
    const recorded = [];
    const f = await fixture(t, { skillsets: { start: async (robot, input, enqueue) => { recorded.push(input); return enqueue(robot, { policyId: 'policy-1' }); } } });
    const source = '/workspace/skills';
    f.robots[1].skillsets = [
        { name: 'named', source: '/workspace/named', skills: [{ name: 'x' }], definitions: [{ name: 'S1', skills: ['x'] }] },
        { name: 'individual', source, skills: [{ name: 'one' }], definitions: [{ name: 'One group', skills: ['one'] }] },
    ];
    const setsId = 'named/S1';
    const skillId = 'individual/one';
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { skillsets: [setsId, skillId] })], edges: [] });
    await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    assert.equal(f.started[0].robot.name, 'worker');
    assert.deepEqual(recorded[0].skillSets, ['named/S1']);
    assert.deepEqual(recorded[0].skills, ['individual/one']);
});

test('a live prompt reaches the running phase and is recorded in its log', async t => {
    const f = await fixture(t); await f.service.createWorkflow({ ...graph(), edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const instance = flow.instances[0];
    await f.service.store.writeOutput(flow.id, instance.id, 'Previous output without a newline');
    const result = await f.service.messageInstance(flow.id, instance.id, '  keep going  ');
    assert.deepEqual(f.messages, [{ robot: f.started[0].robot, taskId: f.started[0].taskId, prompt: 'keep going' }]);
    assert.equal(result.delivery, 'sent');
    assert.match(await f.service.getInvocationLog(flow.id, instance.id), /Previous output without a newline\nyou> keep going\n\n/);
    await f.service.messageInstance(flow.id, instance.id, 'First line\nSecond line');
    assert.match(await f.service.getInvocationLog(flow.id, instance.id), /\nyou> First line\nyou> Second line\n\n/);
    await assert.rejects(() => f.service.messageInstance(flow.id, 'inv_000000000000000000000000', 'x'), { statusCode: 404 });
    await assert.rejects(() => f.service.messageInstance(flow.id, instance.id, ''), /prompt/);
});

test('workflow resume sends an English prompt on its own log line', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const instance = flow.instances[0];
    f.service.onRuntimeTaskEvent({ kind: 'state', taskId: f.started[0].taskId, state: 'running' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.pauseFlow(flow.id);
    await f.service.store.writeOutput(flow.id, instance.id, 'Interrupted output');
    await f.service.resumeFlow(flow.id);
    assert.equal(f.resumed[0].prompt, 'Continue where you left off');
    assert.match(await f.service.getInvocationLog(flow.id, instance.id), /Interrupted output\nyou> Continue where you left off\n\n/);
});

test('continuing a completed phase resumes its session and the run advances from that phase', async t => {
    const f = await fixture(t); await f.service.createWorkflow({ ...graph(), edges: [edge('a', 'b'), edge('b', 'c')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.finish(0, 'A'); await f.finish(1, 'B'); await f.finish(2, 'C');
    let current = await f.service.getFlow(flow.id);
    assert.equal(current.status, 'completed');
    const completedB = current.instances.find(instance => instance.taskId === 'b');
    await assert.rejects(() => f.service.messageInstance(flow.id, completedB.id, 'now'), /running phase/);
    const resumedFlow = await f.service.resumeInstance(flow.id, completedB.id, 'redo b');
    assert.equal(f.resumed.length, 1);
    assert.equal(f.resumed[0].taskId, completedB.runtimeTaskId);
    const resumedB = resumedFlow.instances.find(instance => instance.id === completedB.id);
    assert.notEqual(resumedB.runtimeTaskId, completedB.runtimeTaskId);
    assert.equal(resumedB.state, 'running');
    assert.equal(resumedFlow.status, 'running');
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: resumedB.runtimeTaskId, state: 'completed', result: 'B2' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const after = await f.service.getFlow(flow.id);
    assert.equal(after.status, 'running');
    assert.equal(after.instances.filter(instance => instance.taskId === 'c').length, 2);
    assert.match(await f.service.getInvocationLog(flow.id, completedB.id), /you> redo b/);
    const queuedC = after.instances.find(instance => instance.state === 'queued');
    await assert.rejects(() => f.service.resumeInstance(flow.id, queuedC.id, 'again'), /can continue/);
    const before = (await f.service.getInvocationLog(flow.id, completedB.id)).match(/you>/g).length;
    const resumedWithoutPrompt = await f.service.resumeInstance(flow.id, completedB.id, '   ');
    assert.equal(resumedWithoutPrompt.instances.find(instance => instance.id === completedB.id).state, 'running');
    assert.equal(f.resumed.length, 2);
    assert.equal(f.resumed[1].prompt, '');
    assert.equal((await f.service.getInvocationLog(flow.id, completedB.id)).match(/you>/g).length, before);
});

test('async generation streams task logs and returns the validated graph', async t => {
    const f = await fixture(t);
    const { id } = await f.service.startGeneration({ description: 'Make a graph' });
    while (!f.started.length) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.started[0].robot.name, 'default');
    f.service.runtimeManager.taskStatus = () => ({ logTail: 'working on it' });
    assert.deepEqual(f.service.generationInfo(id), { id, status: 'running', log: 'working on it', graph: null, error: null });
    await f.finish(0, JSON.stringify(graph()));
    let done = null;
    for (let attempt = 0; attempt < 100 && done?.status !== 'completed'; attempt++) {
        done = f.service.generationInfo(id) || done;
        if (done?.status !== 'completed') await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(done.status, 'completed');
    assert.equal(done.graph.entryTaskId, 'a');
    assert.equal(done.graph.defaultObjective, 'Make a graph');
    assert.equal(f.service.generationInfo(id), null);
});

test('cancelling an async generation stops its runtime task', async t => {
    const f = await fixture(t);
    const { id } = await f.service.startGeneration({ description: 'Make a graph' });
    while (!f.started.length) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.service.cancelGeneration(id), { id, status: 'cancelled', graph: null, error: 'Graph generation cancelled' });
    assert.deepEqual(f.stopped, [f.started[0].taskId]);
    assert.equal(f.service.generationInfo(id), null);
    assert.equal(f.service.cancelGeneration(id), null);
});

test('cancelling a generation releases the pending runtime completion and ignores later output', async t => {
    const f = await fixture(t);
    const { id } = await f.service.startGeneration({ description: 'Read' });
    while (!f.started.length) await new Promise(resolve => setImmediate(resolve));
    f.service.cancelGeneration(id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.service.generations.size, 0);
    await f.finish(0, JSON.stringify(graph()));
    assert.equal(f.service.generationInfo(id), null); assert.equal(await f.service.registry.get('example'), null);
});

test('Save needs a description, a task and every prompt; other gaps are warnings until a run starts', async t => {
    const f = await fixture(t);
    await assert.rejects(f.service.createWorkflow({ ...graph(), description: ' ' }), /Add a workflow description before saving/);
    await assert.rejects(f.service.createWorkflow({ ...graph(), entryTaskId: '', tasks: [], edges: [] }), /Add at least one task before saving/);
    await assert.rejects(f.service.createWorkflow({ ...graph(), tasks: [task('a'), task('b', { prompt: '' }), task('c')] }), /Task b needs a prompt before saving/);
    const saved = await f.service.createWorkflow({ ...graph(), tasks: [task('a'), task('b', { name: '' }), task('c')] });
    await assert.rejects(f.service.updateWorkflow(saved.id, { ...saved, description: '' }), /Add a workflow description before saving/);
    assert.equal(saved.tasks[1].name, '');
    assert.ok((await f.service.validateDraft(saved)).diagnostics.some(item => item.message === 'Task b needs a name'));
    await assert.rejects(f.service.startFlow({ workflowTypeId: saved.id, objective: 'Work' }), /not ready to run: Task b needs a name/);
    assert.equal(f.started.length, 0);
});

test('human input commits before routing and concurrent answers resume the same visit once', async t => {
    const f = await fixture(t);
    const released = [];
    f.service.runtimeManager.releaseWorkflowSession = id => released.push(id);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true, executionType: 'browser' }), task('b')], edges: [edge('a', 'b')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const runtimeTaskId = f.started[0].taskId;
    assert.equal(f.started[0].request.allowsHumanInput, true);
    const input = { question: 'Which customer?', options: ['Retail', 'Business', 'Enterprise'] };
    const question = await f.service.requestHumanInput(runtimeTaskId, input);
    assert.equal((await f.service.requestHumanInput(runtimeTaskId, input)).id, question.id);
    assert.equal((await f.service.getFlow(flow.id)).status, 'paused');
    await assert.rejects(f.service.answerHumanInput(flow.id, { requestId: question.id, option: 0 }), /finishing/);
    await assert.rejects(f.service.resumeFlow(flow.id), /pending human-input/);
    await assert.rejects(f.service.resumeInstance(flow.id, flow.instances[0].id, 'skip'), /pending human-input/);
    await f.finish(0, 'Waiting for the user.');
    assert.deepEqual(released, []);
    const paused = await f.service.getFlow(flow.id);
    assert.equal(paused.humanInput.executionEnded, true);
    assert.equal(paused.instances.length, 1);
    assert.equal(f.started.length, 1);
    const answers = await Promise.allSettled([
        f.service.answerHumanInput(flow.id, { requestId: question.id, option: 3, text: 'Partners' }, 'user-1'),
        f.service.answerHumanInput(flow.id, { requestId: question.id, option: 1 }, 'user-2'),
    ]);
    assert.equal(answers.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(f.resumed.length, 1);
    assert.equal(f.resumed[0].taskId, runtimeTaskId);
    assert.equal(f.resumed[0].prompt, 'My answer to your question is: Partners');
    const resumed = await f.service.getFlow(flow.id);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.humanInput.answeredBy, 'user-1');
    assert.equal(resumed.instances[0].id, flow.instances[0].id);
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: resumed.instances[0].runtimeTaskId, state: 'completed', result: 'Now done' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal(f.started.length, 2);
    assert.deepEqual(released, [resumed.instances[0].runtimeTaskId]);
    assert.equal((await f.service.getFlow(flow.id)).instances[1].taskId, 'b');
});

test('human input rejects disabled nodes, stale executions and malformed questions', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), edges: [] });
    await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const id = f.started[0].taskId;
    await assert.rejects(f.service.requestHumanInput(id, { question: 'Q', options: ['a', 'b'] }), /three/);
    await assert.rejects(f.service.requestHumanInput(id, { question: 'Q', options: ['a', 'a', 'b'] }), /distinct/);
    await assert.rejects(f.service.requestHumanInput(id, { question: 'Q', options: ['a', 'b', 'c'] }), /not allowed/);
    await f.finish(0);
    await assert.rejects(f.service.requestHumanInput(id, { question: 'Q', options: ['a', 'b', 'c'] }), /no longer active/);
    assert.throws(() => normalizeWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: 'true' })], edges: [] }), /boolean/);
});

test('human-input answer restores the pending question when continuation cannot start', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const question = await f.service.requestHumanInput(f.started[0].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    await f.finish(0, 'Waiting', 'failed');
    f.service.runtimeManager.resumeTask = async () => { throw new Error('Robot unavailable'); };
    await assert.rejects(f.service.answerHumanInput(flow.id, { requestId: question.id, option: 0 }), /Robot unavailable/);
    const paused = await f.service.getFlow(flow.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.humanInput.status, 'pending');
    assert.equal(paused.instances[0].runtimeTaskId, f.started[0].taskId);
});

test('pending question survives restart and can be answered after the old task is gone', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const question = await f.service.requestHumanInput(f.started[0].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    await f.service.close();
    await f.service.initialize();
    const recovered = await f.service.getFlow(flow.id);
    assert.equal(recovered.humanInput.id, question.id);
    assert.equal(recovered.humanInput.executionEnded, true);
    assert.equal(recovered.status, 'paused');
    assert.equal((await f.service.answerHumanInput(flow.id, { requestId: question.id, option: 2 })).status, 'running');
    assert.equal(f.resumed[0].prompt, 'My answer to your question is: c');
});

test('a resumed task can ask another question and stale replies cannot answer it', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const input = { question: 'Q?', options: ['a', 'b', 'c'] };
    const first = await f.service.requestHumanInput(f.started[0].taskId, input);
    await f.finish(0);
    const resumed = await f.service.answerHumanInput(flow.id, { requestId: first.id, option: 0 });
    const taskId = resumed.instances[0].runtimeTaskId;
    const second = await f.service.requestHumanInput(taskId, input);
    assert.notEqual(second.id, first.id);
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId, state: 'completed', result: 'Waiting again' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await assert.rejects(f.service.answerHumanInput(flow.id, { requestId: first.id, option: 0 }), /no longer waiting/);
    assert.equal((await f.service.getFlow(flow.id)).humanInput.id, second.id);
});

test('a child question pauses the parent join and answering resumes the graph', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one', { allowsHumanInput: true })], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    await f.finish(0, '# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nchild\n# prompt\nChoose customer');
    const child = (await f.service.listFlows()).find(flow => flow.parentFlowId === parent.id);
    const request = await f.service.requestHumanInput(f.started[1].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    await f.finish(1, 'Waiting');
    assert.equal((await f.service.getFlow(parent.id)).status, 'paused');
    const continued = await f.service.answerHumanInput(child.id, { requestId: request.id, option: 0 });
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: continued.instances[0].runtimeTaskId, state: 'completed', result: 'Done' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal((await f.service.getFlow(parent.id)).instances.at(-1).taskId, 'end');
    assert.equal(f.started.length, 3);
});

test('a terminal event queued behind the question cannot route even without routing output', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true }), task('b'), task('c')] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const asking = f.service.requestHumanInput(f.started[0].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    const ending = f.finish(0, 'Waiting without a nextEdgeId');
    await Promise.all([asking, ending]);
    const paused = await f.service.getFlow(flow.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.error, null);
    assert.equal(paused.humanInput.executionEnded, true);
    assert.equal(f.started.length, 1);
});


test('a missing output directory does not leave a finished human-input execution unanswerable', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    await f.service.requestHumanInput(f.started[0].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    f.service.store.writeOutput = async () => { throw new Error('Output unavailable'); };
    await f.finish(0, 'Waiting');
    const paused = await f.service.getFlow(flow.id);
    assert.equal(paused.humanInput.executionEnded, true);
    assert.equal(paused.instances[0].outputUnavailable, true);
});

test('termination is irreversible, survives restart and ignores late runtime events', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const instance = flow.instances[0];
    const ending = f.service.terminateFlow(flow.id);
    f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: instance.runtimeTaskId, state: 'completed', result: '#Edge\na-b' });
    await ending;
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    let current = await f.service.getFlow(flow.id);
    assert.equal(current.status, 'terminated');
    assert.equal(current.instances.length, 1);
    assert.equal(current.instances[0].state, 'terminated');
    assert.ok(f.stopped.includes(instance.runtimeTaskId));
    await assert.rejects(f.service.resumeFlow(flow.id), /Terminated/);
    await assert.rejects(f.service.resumeInstance(flow.id, instance.id, 'Continue'), /Terminated/);
    assert.equal(f.started[0].request.workflowRunId, flow.id);
    await assert.rejects(f.service.runtimeManager.assertHumanInputAnswered(instance.runtimeTaskId), /Terminated/);
    await assert.rejects(f.service.runtimeManager.assertHumanInputAnswered('previous-attempt', flow.id), /Terminated/);
    await f.service.initialize();
    await f.service.pauseFlow(flow.id);
    current = await f.service.terminateFlow(flow.id);
    assert.equal(current.status, 'terminated');
    assert.equal(f.started.length, 1);
});

test('termination cancels pending human input and stops the still-running question author', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { allowsHumanInput: true })], edges: [] });
    const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
    const question = await f.service.requestHumanInput(f.started[0].taskId, { question: 'Q?', options: ['a', 'b', 'c'] });
    await f.service.terminateFlow(flow.id);
    await assert.rejects(f.service.answerHumanInput(flow.id, { requestId: question.id, option: 0 }));
    await f.finish(0, 'Waiting');
    await f.service.initialize();
    const current = await f.service.getFlow(flow.id);
    assert.equal(current.status, 'terminated');
    assert.equal(current.humanInput.status, 'cancelled');
    assert.ok(f.stopped.includes(f.started[0].taskId));
});

test('terminating a parent terminates running and pending children without launching the next node', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator',
        tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' },
            { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work' });
    await f.finish(0, JSON.stringify({ nextEdgeId: 'delegate', afterWorkflowsEdgeId: 'after',
        workflows: [{ workflowTypeId: 'child', prompt: 'First' }, { workflowTypeId: 'child', prompt: 'Second' }] }));
    const children = (await f.service.listFlows()).filter(flow => flow.parentFlowId === parent.id);
    assert.equal(children.length, 2);
    await f.service.terminateFlow(parent.id);
    await f.finish(1, 'Late child output');
    for (const child of children) {
        assert.equal((await f.service.getFlow(child.id)).status, 'terminated');
        await assert.rejects(f.service.resumeFlow(child.id), /Terminated/);
    }
    await assert.rejects(f.service.resumeInstance(parent.id, parent.instances[0].id, 'Again'), /Terminated/);
    assert.equal((await f.service.getFlow(parent.id)).status, 'terminated');
    assert.equal(f.started.length, 2);
});

test('startup does not wait for the marketplace; the Code Development preset appears once it answers', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboflow-preset-'));
    let attempts = 0;
    const repositoriesClient = { listRepositories: async () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error('Marketplace request failed: EDGE_GENERATION_INACTIVE'), { code: 'EDGE_GENERATION_INACTIVE' });
        return [{ name: 'DocumentationSkills', source: root, origin: 'local' }];
    } };
    const service = new RoboFlowService({ robotStore: { list: async () => [] }, runtimeManager: { resolveCwd: async value => value || root },
        skillsets: { repositoriesClient }, databaseFile: path.join(root, 'roboflow.sqlite'), workflowsDirectory: path.join(root, 'old'), presetRetryMs: 10 });
    const errors = [];
    const originalError = console.error;
    console.error = (message) => errors.push(String(message));
    t.after(async () => { console.error = originalError; await service.close(); await fs.rm(root, { recursive: true, force: true }); });
    await service.initialize();
    assert.equal(await service.registry.get('code-development'), null);
    assert.ok(await service.registry.get('default'));
    assert.equal(await service.presetReady, true);
    assert.equal(attempts, 3);
    assert.ok(await service.registry.get('code-development'));
    assert.equal(errors.filter((line) => line.includes('Code Development workflow is not available yet')).length, 1);
});

test('closing the service stops a preset retry that is still waiting', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roboflow-preset-close-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const service = new RoboFlowService({ robotStore: { list: async () => [] }, runtimeManager: { resolveCwd: async value => value || root },
        skillsets: { repositoriesClient: { listRepositories: async () => { throw new Error('unavailable'); } } },
        databaseFile: path.join(root, 'roboflow.sqlite'), workflowsDirectory: path.join(root, 'old'), presetRetryMs: 60000 });
    const originalError = console.error;
    console.error = () => {};
    try {
        await service.initialize();
        await service.close();
        assert.equal(await service.presetReady, false);
    } finally { console.error = originalError; }
});

test('forced failure affects only its phase and keeps workflow state priority', async t => {
    const f = await fixture(t); await f.service.createWorkflow(graph());
    for (const otherState of [null, 'running', 'paused']) {
        const flow = await f.service.startFlow({ workflowTypeId: 'example', objective: 'Work' });
        const runtimeTaskId = f.started.at(-1).taskId;
        if (otherState) await f.service.store.update(flow.id, current => {
            current.instances.push({ ...f.service._instance('b', current.instances.length), state: otherState });
        });
        f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: runtimeTaskId, state: 'failed', forcedFailure: true, error: 'Deployment access is unavailable.' });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        const updated = await f.service.store.get(flow.id);
        assert.equal(updated.instances[0].state, 'failed');
        assert.equal(updated.instances[0].error, 'Deployment access is unavailable.');
        assert.equal(updated.status, otherState || 'failed');
        if (otherState) assert.equal(updated.instances[1].state, otherState);
        const count = f.started.length;
        f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: runtimeTaskId, state: 'completed', result: 'Wrong success' });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        assert.equal((await f.service.store.get(flow.id)).instances[0].state, 'failed');
        assert.equal(f.started.length, count);
    }
    assert.deepEqual(f.stopped, []);
});

// Live Sessions ownership: flows keep the signed principal of whoever started
// them; every phase, child flow and continuation carries it unchanged.
test('a flow stores the signed owner and every dispatched phase carries owner and phase association', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work', createdBy: 'alice', ownerPrincipal: 'user:alice' });
    assert.equal((await f.service.store.get(flow.id)).ownerPrincipal, 'user:alice');
    const first = (await f.service.getFlow(flow.id)).instances[0];
    assert.equal(f.started[0].request.ownerPrincipal, 'user:alice');
    assert.equal(f.started[0].request.workflowRunId, flow.id);
    assert.equal(f.started[0].request.workflowInstanceId, first.id);
    await f.finish(0, '#Edge\na-b');
    const second = (await f.service.getFlow(flow.id)).instances[1];
    assert.equal(f.started[1].request.ownerPrincipal, 'user:alice');
    assert.equal(f.started[1].request.workflowInstanceId, second.id);
    // Unsigned or malformed owners are the system owner.
    for (const owner of [undefined, null, 'alice', '', 'user:']) {
        const other = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work', ownerPrincipal: owner });
        assert.equal((await f.service.store.get(other.id)).ownerPrincipal, null, String(owner));
        assert.equal(f.started.at(-1).request.ownerPrincipal, null, String(owner));
    }
});

test('child workflows inherit the parent owner', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work', ownerPrincipal: 'user:alice' });
    await f.finish(0, `# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nchild\n# prompt\nDo it.`);
    const [childId] = (await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    assert.equal((await f.service.store.get(childId)).ownerPrincipal, 'user:alice');
    assert.equal(f.started[1].request.ownerPrincipal, 'user:alice');
    assert.equal(f.started[1].request.workflowRunId, childId);
});

test('a re-dispatched never-started phase keeps the flow owner', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work', ownerPrincipal: 'user:alice' });
    await f.service.pauseFlow(flow.id);
    await f.service.resumeInstance(flow.id, (await f.service.getFlow(flow.id)).instances[0].id, 'Again');
    assert.equal(f.started.length, 2);
    assert.equal(f.started[1].request.ownerPrincipal, 'user:alice');
});

test('runtime admission events never change phase state or start time', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    f.service.onRuntimeTaskEvent({ kind: 'admitted', taskId: f.started[0].taskId, state: 'running' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const [phase] = (await f.service.getFlow(flow.id)).instances;
    assert.equal(phase.state, 'queued');
    assert.equal(phase.startedAt, null);
});

test('with the Live Sessions source wired after it, RoboFlow still advances and the phase row ends', async t => {
    const { LiveSessionsRegistry } = await import('../server/live-sessions/registry.mjs');
    const { RuntimeLiveSource, composeTaskObservers } = await import('../server/live-sessions/runtime-source.mjs');
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const registry = new LiveSessionsRegistry({ log: () => {} });
    const source = new RuntimeLiveSource({ registry, runtimeManager: f.service.runtimeManager, robotStore: f.service.robotStore, roboflow: f.service, workspaceRoot: f.root });
    const order = [];
    const observe = composeTaskObservers(event => { order.push(`roboflow:${event.kind}`); f.service.onRuntimeTaskEvent(event); },
        [event => { order.push(`live:${event.kind}`); source.onRuntimeTaskEvent(event); }]);
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work', ownerPrincipal: 'user:alice' });
    const first = f.started[0];
    // The real runtime announces admission with the request's owner and phase.
    observe({ kind: 'admitted', robotId: first.robot.id, robotName: first.robot.name, taskId: first.taskId, type: first.type, state: 'queued',
        cwd: first.request.cwd, ownerPrincipal: first.request.ownerPrincipal, workflowRunId: first.request.workflowRunId, workflowInstanceId: first.request.workflowInstanceId });
    observe({ kind: 'progress', taskId: first.taskId, chunk: 'working' });
    observe({ kind: 'terminal', taskId: first.taskId, state: 'completed', result: '#Edge\na-b' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal(f.service.bindings.has(first.taskId), false, 'RoboFlow forgot the binding');
    assert.equal(f.started.length, 2, 'RoboFlow advanced to the next phase');
    assert.equal((await f.service.getFlow(flow.id)).instances[0].state, 'completed');
    const [row] = registry.list({ principal: 'user:alice', canAdmin: false });
    assert.equal(row.kind, 'workflow-phase');
    assert.equal(row.status, 'finished');
    assert.deepEqual(order, ['roboflow:admitted', 'live:admitted', 'roboflow:progress', 'live:progress', 'roboflow:terminal', 'live:terminal']);
});

test('RoboFlow continuations name their phase, and a message to a phase that is not running is run_ended', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow(graph());
    const options = [];
    const resumeTask = f.service.runtimeManager.resumeTask;
    f.service.runtimeManager.resumeTask = (robot, taskId, prompt, opts = {}) => { options.push(opts); return resumeTask(robot, taskId, prompt, opts); };
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const [phase] = (await f.service.getFlow(flow.id)).instances;
    f.service.onRuntimeTaskEvent({ kind: 'state', taskId: f.started[0].taskId, state: 'running' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.finish(0, 'Partial', 'paused');
    await assert.rejects(f.service.messageInstance(flow.id, phase.id, 'hello'), (error) => error.liveOutcome === 'run_ended');
    await f.service.resumeInstance(flow.id, phase.id, 'Continue');
    assert.equal(options.length, 1);
    assert.equal(options[0].workflowInstanceId, phase.id);
    assert.match(options[0].runtimeTaskId, /^[0-9a-f-]{36}$/u);
});

test('a workflow a robot started may use only that robot, checked for every task before anything starts', async t => {
    const f = await fixture(t);
    const source = '/workspace/skills';
    const repo = { name: 'local', source, skills: [{ name: 'one' }, { name: 'two' }], definitions: [{ name: 'S1', skills: ['one'] }, { name: 'S2', skills: ['two'] }] };
    f.robots[0].skillsets = [{ ...repo, active: ['one'] }];
    f.robots[1].skillsets = [{ ...repo, active: ['two'] }];
    const [first, second] = ['local/S1', 'local/S2'];
    const refusal = /can only use that robot/u;
    const flows = async () => (await f.service.listFlows()).length;
    await f.service.createWorkflow({ ...graph(), id: 'solo', tasks: [task('a', { skillsets: [first] })], edges: [] });
    await f.service.createWorkflow({ ...graph(), id: 'pair', tasks: [task('a', { skillsets: [first] }), task('b', { skillsets: [second] })], edges: [edge('a', 'b')] });
    // Another robot is refused and nothing starts.
    await assert.rejects(f.service.startFlow({ workflowTypeId: 'solo', objective: 'Work', restrictToRobot: 'worker-id' }), refusal);
    assert.deepEqual([f.started.length, await flows()], [0, 0]);
    // The same robot works, and every task of the flow runs on it.
    const own = await f.service.startFlow({ workflowTypeId: 'solo', objective: 'Work', restrictToRobot: 'default-id' });
    assert.equal(own.restrictToRobot, 'default-id');
    assert.deepEqual(f.started.map(item => item.robot.id), ['default-id']);
    // A workflow that needs two robots is refused whole, before its first task starts.
    await assert.rejects(f.service.startFlow({ workflowTypeId: 'pair', objective: 'Work', restrictToRobot: 'default-id' }), refusal);
    assert.deepEqual([f.started.length, await flows()], [1, 1]);
    // A flow started from the screen is not restricted.
    const open = await f.service.startFlow({ workflowTypeId: 'pair', objective: 'Work' });
    assert.equal(open.restrictToRobot, undefined);
    assert.deepEqual(f.started.slice(1).map(item => item.robot.id), ['default-id']);
    // The default workflow picks the robot named default: another robot is refused, that robot works.
    await assert.rejects(f.service.startFlow({ workflowTypeId: 'default', objective: 'Work', executionType: 'terminal', restrictToRobot: 'worker-id' }), refusal);
    const before = f.started.length;
    await f.service.startFlow({ workflowTypeId: 'default', objective: 'Work', executionType: 'terminal', restrictToRobot: 'default-id' });
    assert.deepEqual(f.started.slice(before).map(item => item.robot.id), ['default-id']);
    // A later phase keeps the constraint from the stored flow.
    const stored = await f.service.store.get(own.id);
    assert.equal(stored.restrictToRobot, 'default-id');
});

// The random pick favours the last matching robot, so only the constraint can keep a task on the restricted one.
test('a constrained flow keeps its robot in a later phase, a redispatched paused phase and its child workflows', async t => {
    const f = await fixture(t, { random: () => 0.99 });
    const source = '/workspace/skills';
    const repo = { name: 'local', source, skills: [{ name: 'one' }, { name: 'two' }], definitions: [{ name: 'S1', skills: ['one'] }, { name: 'S2', skills: ['two'] }] };
    f.robots[0].skillsets = [{ ...repo, active: ['one'] }];
    f.robots[1].skillsets = [{ ...repo, active: ['two'] }];
    const owners = () => f.started.map(item => item.robot.id);
    const unconstrained = await f.service.createWorkflow({ ...graph(), id: 'chain', tasks: [task('a'), task('b')], edges: [edge('a', 'b')] }).then(() => f.service.startFlow({ workflowTypeId: 'chain', objective: 'Work' }));
    assert.deepEqual(owners(), ['worker-id'], 'without the constraint the pick favours the other robot');
    await f.service.pauseFlow(unconstrained.id);
    // A later phase.
    const chain = await f.service.startFlow({ workflowTypeId: 'chain', objective: 'Work', restrictToRobot: 'default-id' });
    await f.finish(1, 'A');
    assert.deepEqual(owners().slice(1), ['default-id', 'default-id']);
    // A paused phase that had not started is dispatched again.
    await f.service.pauseFlow(chain.id);
    const paused = await f.service.startFlow({ workflowTypeId: 'chain', objective: 'Work', restrictToRobot: 'default-id' });
    await f.service.pauseFlow(paused.id);
    const before = f.started.length;
    await f.service.resumeFlow(paused.id);
    assert.deepEqual(owners().slice(before), ['default-id']);
    // Child workflows inherit the constraint, and one that needs the other robot is refused before any child exists.
    await f.service.createWorkflow({ id: 'child', name: 'Child', description: 'Child workflow', entryTaskId: 'one', tasks: [task('one')], edges: [] });
    await f.service.createWorkflow({ id: 'other', name: 'Other', description: 'Needs the worker', entryTaskId: 'one', tasks: [task('one', { skillsets: ['local/S2'] })], edges: [] });
    await f.service.createWorkflow({ id: 'parent', name: 'Parent', description: 'Parent workflow', entryTaskId: 'creator', tasks: [task('creator', { creator: true }), task('end')],
        edges: [{ id: 'delegate', sourceTaskId: 'creator', targetTaskId: 'run-workflows' }, { id: 'after', sourceTaskId: 'run-workflows', targetTaskId: 'end' }] });
    const plan = id => `${humanReport('Delegate.')}\n\n# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\n${id}\n# prompt\nGo`;
    const parent = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work', restrictToRobot: 'default-id' });
    const creatorIndex = f.started.length - 1;
    await f.finish(creatorIndex, plan('child'));
    const [childId] = (await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    assert.equal((await f.service.getFlow(childId)).restrictToRobot, 'default-id');
    assert.equal(f.started.at(-1).robot.id, 'default-id');
    const refused = await f.service.startFlow({ workflowTypeId: 'parent', objective: 'Work', restrictToRobot: 'default-id' });
    await f.finish(f.started.length - 1, plan('other'));
    const failed = await f.service.getFlow(refused.id);
    assert.equal(failed.status, 'failed'); assert.match(failed.error, /can only use that robot/u);
    assert.equal(failed.instances[0].childFlowIds, undefined);
});

test('an opted-in batch continues after a failed child without reporting that child successful', async t => {
    const f=await fixture(t);
    await f.service.createWorkflow({id:'isolated-child',name:'One item',description:'Process one isolated item',entryTaskId:'work',tasks:[task('work')],edges:[]});
    await f.service.createWorkflow({id:'isolated-parent',name:'Batch',description:'Continue independent items',entryTaskId:'creator',tasks:[task('creator',{creator:true,continueOnChildFailure:true}),task('end')],edges:[{id:'delegate',sourceTaskId:'creator',targetTaskId:'run-workflows'},{id:'after',sourceTaskId:'run-workflows',targetTaskId:'end'}]});
    const parent=await f.service.startFlow({workflowTypeId:'isolated-parent',objective:'Process independent items',folder:f.root});
    await f.finish(0,'# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\nisolated-child\n# prompt\nItem one\n# workflow\nisolated-child\n# prompt\nItem two');
    const [one,two]=(await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    await f.finish(1,'First item could not be generated','failed');
    assert.equal((await f.service.getFlow(one)).status,'failed');
    assert.equal((await f.service.getFlow(two)).status,'running');
    assert.equal(f.started.length,3,'the second child must run despite the failed predecessor');
    await f.service.store.update(two, flow => { flow.instances[0].startedAt = new Date().toISOString(); });
    const secondTask = f.started[2].taskId;
    f.service.onRuntimeTaskEvent({kind:'terminal', taskId:secondTask, state:'paused', error:'Task paused by user'});
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal((await f.service.getFlow(two)).status,'paused');
    assert.equal((await f.service.getFlow(parent.id)).status,'paused');
    await f.service.resumeFlow(parent.id);
    assert.equal(f.resumed[0].taskId,secondTask);
    await f.finish(f.resumed[0].nextTaskId,'Second item completed');
    assert.equal(f.started.length,4,'the parent reconciliation phase must run');
    const current=await f.service.getFlow(parent.id);
    assert.equal(current.instances.at(-1).taskId,'end');
    assert.equal(current.instances.find(visit=>visit.taskId==='run-workflows').state,'completed');
    assert.equal((await f.service.getFlow(one)).status,'failed','child failure remains visible');
    await f.finish(3,'Batch includes one failed and one successful item');
    assert.equal((await f.service.getFlow(parent.id)).status,'completed');
});

test('child failure continuation is opt-in and cannot be enabled on ordinary tasks', () => {
    assert.throws(()=>normalizeWorkflow({...graph(),tasks:[task('a',{continueOnChildFailure:true})],edges:[]}),/requires a creator/);
    assert.throws(()=>normalizeWorkflow({...graph(),tasks:[task('a',{creator:true,continueOnChildFailure:'true'})],edges:[]}),/requires a creator/);
    const normalized=normalizeWorkflow({...graph(),tasks:[task('a',{creator:true,continueOnChildFailure:true})],edges:[]});
    assert.equal(normalized.tasks[0].continueOnChildFailure,true);
    assert.equal(normalizeWorkflow({...graph(),tasks:[task('a',{creator:true})],edges:[]}).tasks[0].continueOnChildFailure,undefined);
});

test('an isolated batch also advances when a child cannot acquire a matching robot', async t => {
    const f=await fixture(t);
    await f.service.createWorkflow({id:'cannot-run',name:'Unavailable item',description:'Requires a missing skill',entryTaskId:'work',tasks:[task('work',{skillsets:['missing/skill']})],edges:[]});
    await f.service.createWorkflow({id:'can-run',name:'Available item',description:'Can process another item',entryTaskId:'work',tasks:[task('work')],edges:[]});
    await f.service.createWorkflow({id:'independent-items',name:'Independent batch',description:'Unavailable items do not block available ones',entryTaskId:'creator',tasks:[task('creator',{creator:true,continueOnChildFailure:true}),task('end')],edges:[{id:'delegate',sourceTaskId:'creator',targetTaskId:'run-workflows'},{id:'after',sourceTaskId:'run-workflows',targetTaskId:'end'}]});
    const parent=await f.service.startFlow({workflowTypeId:'independent-items',objective:'Process independent requests',folder:f.root,restrictToRobot:'default-id'});
    await f.finish(0,'# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\ncannot-run\n# prompt\nUnavailable item\n# workflow\ncan-run\n# prompt\nAvailable item');
    const [unavailable,available]=(await f.service.getFlow(parent.id)).instances[0].childFlowIds;
    assert.equal((await f.service.getFlow(unavailable)).status,'failed');
    assert.match((await f.service.getFlow(unavailable)).error,/matching skillsets/);
    assert.equal((await f.service.getFlow(available)).status,'running');
    assert.equal(f.started.length,2,'the unavailable child starts no robot but the next item starts normally');
    assert.equal(f.started[1].robot.id,'default-id','continuation must not broaden the inherited robot restriction');
});

test('terminating an independent batch still stops its children and never advances', async t => {
    const f=await fixture(t);
    await f.service.createWorkflow({id:'one-book',name:'One book',description:'One book',entryTaskId:'work',tasks:[task('work')],edges:[]});
    await f.service.createWorkflow({id:'books',name:'Books',description:'Independent books',entryTaskId:'creator',tasks:[task('creator',{creator:true,continueOnChildFailure:true}),task('end')],edges:[{id:'delegate',sourceTaskId:'creator',targetTaskId:'run-workflows'},{id:'after',sourceTaskId:'run-workflows',targetTaskId:'end'}]});
    const parent=await f.service.startFlow({workflowTypeId:'books',objective:'Books'});
    await f.finish(0,'# nextEdgeId\ndelegate\n# afterWorkflowsEdgeId\nafter\n# workflow\none-book\n# prompt\nOne book');
    await f.service.terminateFlow(parent.id);await f.finish(1,'Late failure','failed');
    assert.equal((await f.service.getFlow(parent.id)).status,'terminated');
    assert.equal(f.started.length,2);assert.ok(!(await f.service.getFlow(parent.id)).instances.some(visit=>visit.taskId==='end'));
});


test('native account failure retries the same phase on each matching robot at most once', async t => {
    const f = await fixture(t);
    const released = [];
    f.service.runtimeManager.releaseWorkflowSession = id => released.push(id);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a', { executionType: 'desktop' })], edges: [] });
    const run = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const fail = async (index, extra = {}) => {
        f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: f.started[index].taskId, state: 'failed', error: 'Native account unavailable',
            availabilityFailure: { source: 'ala', agent: 'codex', category: 'credits' }, ...extra });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    };
    await fail(0);
    assert.deepEqual(released, [f.started[0].taskId]);
    assert.equal(f.started.length, 2);
    assert.notEqual(f.started[0].robot.id, f.started[1].robot.id);
    assert.notEqual(f.started[0].taskId, f.started[1].taskId);
    assert.equal(f.started[1].request.cwd, f.started[0].request.cwd);
    assert.match(f.started[1].request.task, /Inspect the existing files/);
    let current = await f.service.store.get(run.id);
    assert.equal(current.instances.length, 1);
    assert.equal(current.instances[0].availabilityAttempts.length, 1);
    const history = f.service.robotStore.executionHistory;
    const original = history.list(f.started[0].robot.id, 'user:alice');
    assert.equal(original.unseenCount, 1);
    assert.equal(original.entries[0].workflow.id, run.id);
    assert.equal(original.entries[0].workflow.name, 'Example');
    assert.equal(original.entries[0].message, 'Native account unavailable');
    assert.equal(original.entries[0].replacement.robotId, f.started[1].robot.id);
    assert.equal(original.entries[0].replacement.taskId, f.started[1].taskId);
    assert.equal(current.instances[0].id, run.instances[0].id);
    assert.equal(current.status, 'running');
    await fail(0); // Late duplicate belongs to the retired attempt.
    assert.equal(f.started.length, 2);
    await fail(1);
    assert.deepEqual(released, f.started.map(entry => entry.taskId));
    current = await f.service.store.get(run.id);
    assert.equal(current.status, 'failed');
    assert.equal(current.instances[0].availabilityAttempts.length, 2);
    assert.equal(history.summary(f.started[0].robot.id, 'user:alice').unseenCount, 1);
    const exhausted = history.list(f.started[1].robot.id, 'user:alice').entries[0];
    assert.equal(exhausted.replacement, undefined);
    assert.equal(exhausted.replacementStatus, 'none');
    assert.equal(f.started.length, 2);
});

test('failover ignores robot-declared failures and error-shaped text without native evidence', async t => {
    for (const extra of [{}, { forcedFailure: true, availabilityFailure: { source: 'ala', agent: 'codex', category: 'credits' } }]) {
        const f = await fixture(t);
        await f.service.createWorkflow({ ...graph(), tasks: [task('a')], edges: [] });
        const run = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
        f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: f.started[0].taskId, state: 'failed',
            error: 'ALA exited with 1: ALA execution failed (5): usage limit reached HTTP 429 insufficient funds', ...extra });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        assert.equal((await f.service.store.get(run.id)).status, 'failed');
        assert.equal(f.started.length, 1);
    }
});

test('account failover preserves robot restrictions and never restarts a paused workflow', async t => {
    for (const paused of [false, true]) {
        const f = await fixture(t);
        await f.service.createWorkflow({ ...graph(), tasks: [task('a')], edges: [] });
        const run = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work', restrictToRobot: f.robots[1].id });
        if (paused) await f.service.pauseFlow(run.id);
        f.service.onRuntimeTaskEvent({ kind: 'terminal', taskId: f.started[0].taskId, state: 'failed', error: 'Native account unavailable',
            availabilityFailure: { source: 'ala', agent: 'codex', category: 'authentication' } });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        assert.equal(f.started.length, 1);
        assert.equal((await f.service.store.get(run.id)).status, paused ? 'paused' : 'failed');
    }
});


test('robot execution history includes successful workflow phases and manual continuations', async t => {
    const f = await fixture(t);
    await f.service.createWorkflow({ ...graph(), tasks: [task('a')], edges: [] });
    const run = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Work' });
    const robotId = f.started[0].robot.id;
    const history = f.service.robotStore.executionHistory;
    assert.equal(history.list(robotId, 'user:alice').entries[0].state, 'queued');
    await f.finish(0, humanReport('Done'));
    let result = history.list(robotId, 'user:alice');
    assert.equal(result.entries[0].state, 'completed');
    assert.equal(result.entries[0].workflow.id, run.id);
    assert.equal(result.unseenCount, 0);
    await f.service.resumeInstance(run.id, run.instances[0].id, 'Check again');
    result = history.list(robotId, 'user:alice');
    assert.equal(result.total, 2);
    assert.equal(result.entries[0].taskId, f.resumed[0].nextTaskId);
    assert.equal(result.entries[1].state, 'completed');
});

test('Input Guard polls the same objective scan and a user pause prevents dispatch', async t => {
    const { createHash } = await import('node:crypto');
    const objective = 'Review the introductory chapter';
    const digest = createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex');
    const calls = [];
    const firstPoll = Promise.withResolvers();
    let passed = false;
    const f = await fixture(t, { inputGuardPollMs: 5, inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'discard') return { ok: true };
        assert.equal(input.action, 'prepare');
        calls.push(input.id);
        if (calls.length > 1) firstPoll.resolve();
        return { id: input.id, digest, state: passed ? 'passed' : 'pending', ...(passed && { findings: [] }) };
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    const keepAlive = setInterval(() => {}, 100);
    try { await firstPoll.promise; }
    finally { clearInterval(keepAlive); }
    await f.service.pauseFlow(flow.id);
    passed = true;
    assert.equal(f.started.length, 0);
    assert.equal((await f.service.getFlow(flow.id)).status, 'paused');
    await f.service.resumeFlow(flow.id);
    assert.equal(new Set(calls).size, 1);
    assert.equal(f.started.length, 1);
    assert.equal(JSON.parse(f.started[0].request.task).objective, objective);
});

test('termination retains a busy objective scan and retries its original identity after the pin changes', async t => {
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const prior = process.env.INPUT_GUARD_ANALYSIS_ID;
    const analysisId = 'a'.repeat(64);
    process.env.INPUT_GUARD_ANALYSIS_ID = analysisId;
    t.after(() => prior === undefined ? delete process.env.INPUT_GUARD_ANALYSIS_ID : process.env.INPUT_GUARD_ANALYSIS_ID = prior);
    const calls = [];
    let busy = true;
    const f = await fixture(t, { inputGuardPollMs: 60000, inputGuardCall: async (_agent, _tool, input) => {
        calls.push(input);
        if (input.action === 'describe') return describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
        if (input.action === 'prepare') return sealScanResult(input.identity, { state: 'pending', findings: [], pendingChecks: [] });
        if (input.action === 'discard') return { ok: !busy };
        throw Error('unexpected action');
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Private objective', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const saved = await f.service.store.get(flow.id);
    assert.ok(f.service.inputGuardPolls.has(flow.id));
    const reference = saved.quarantine.scanReferences[0];
    assert.equal(reference.identity.analysisId, analysisId);
    await f.service.pauseFlow(flow.id);
    process.env.INPUT_GUARD_ANALYSIS_ID = 'b'.repeat(64);
    await f.service.terminateFlow(flow.id);
    assert.deepEqual((await f.service.store.get(flow.id)).quarantine.scanReferences, [reference]);
    await assert.rejects(fs.access(path.join(f.root, 'quarantine', reference.id)));
    assert.equal((await f.service.getFlow(flow.id)).quarantine, undefined);
    busy = false;
    await f.service.close();
    await f.service.initialize();
    assert.equal((await f.service.store.get(flow.id)).quarantine, undefined);
    assert.deepEqual(calls.filter(call => call.action === 'discard').map(call => call.identity), [reference.identity, reference.identity]);
});

test('termination of a pre-upgrade v2 objective retries its saved hash without the original file', async t => {
    const calls = [];
    let busy = true;
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'discard') { calls.push(input); return { ok: !busy }; }
        throw Error('Scanner unavailable');
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Old request', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.store.update(flow.id, current => {
        current.quarantine.contractVersion = 2;
        delete current.quarantine.scanReferences;
    });
    const { id, sha256 } = (await f.service.store.get(flow.id)).quarantine;
    await fs.unlink(path.join(f.root, 'quarantine', id));
    await f.service.terminateFlow(flow.id);
    assert.deepEqual(calls, [{ action: 'discard', contractVersion: 2, id, objectiveSha256: sha256 }]);
    assert.ok((await f.service.store.get(flow.id)).quarantine);
    busy = false;
    await f.service.close();
    await f.service.initialize();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
    assert.equal((await f.service.store.get(flow.id)).quarantine, undefined);
});

test('a resumed legacy v2 objective keeps its mixed-version cleanup until termination', async t => {
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(() => previous === undefined ? delete process.env.INPUT_GUARD_ANALYSIS_ID : process.env.INPUT_GUARD_ANALYSIS_ID = previous);
    const analysisId = process.env.INPUT_GUARD_ANALYSIS_ID = 'c'.repeat(64);
    const discarded = [];
    let offline = true;
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (offline) throw Error('Scanner unavailable');
        if (input.action === 'describe') return describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
        if (input.action === 'prepare') return sealScanResult(input.identity, { state: 'passed', findings: [], pendingChecks: [] });
        if (input.action === 'discard') { discarded.push(input); return { ok: true }; }
        throw Error('Unexpected request');
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Previous request', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.store.update(flow.id, current => { delete current.quarantine.scanReferences; });
    const { id, sha256 } = (await f.service.store.get(flow.id)).quarantine;
    offline = false;
    await f.service.resumeFlow(flow.id);
    assert.ok(discarded[0].identity);
    await f.service.close();
    await f.service.initialize();
    await f.service.terminateFlow(flow.id);
    assert.deepEqual(discarded[1], { action: 'discard', contractVersion: 2, id, objectiveSha256: sha256 });
});

test('a failed prepare after a pin change cannot hide an older v2 scan from termination', async t => {
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const previous = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(() => previous === undefined ? delete process.env.INPUT_GUARD_ANALYSIS_ID : process.env.INPUT_GUARD_ANALYSIS_ID = previous);
    const old = 'a'.repeat(64), next = 'b'.repeat(64);
    process.env.INPUT_GUARD_ANALYSIS_ID = old;
    const prepares = [], discards = [];
    const f = await fixture(t, { inputGuardPollMs: 60000, inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'describe') return describeScanPolicy({
            revision: 'technical-editorial-v1', analysisId: process.env.INPUT_GUARD_ANALYSIS_ID,
        });
        if (input.action === 'prepare') {
            prepares.push(input.identity.analysisId);
            if (input.identity.analysisId === next) throw Error('Previous job busy');
            return sealScanResult(input.identity, { state: 'pending', findings: [], pendingChecks: [] });
        }
        if (input.action === 'discard') { discards.push(input); return { ok: true }; }
        throw Error('Unexpected request');
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Previous request', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.pauseFlow(flow.id);
    // Simulate the durable snapshot written before the scanner stored flow references.
    await f.service.store.update(flow.id, current => { delete current.quarantine.scanReferences; });
    process.env.INPUT_GUARD_ANALYSIS_ID = next;
    await f.service.resumeFlow(flow.id);
    assert.deepEqual(prepares, [old, next]);
    assert.deepEqual(discards, []);
    const paused = await f.service.store.get(flow.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.quarantine.scanReferences[0].identity.analysisId, next);
    const { id, sha256 } = paused.quarantine;
    await f.service.close();
    await f.service.initialize();
    await f.service.terminateFlow(flow.id);
    assert.deepEqual(discards, [{ action: 'discard', contractVersion: 2, id, objectiveSha256: sha256 }]);
    assert.equal((await f.service.store.get(flow.id)).quarantine, undefined);
    assert.equal(f.started.length, 0);
});

test('termination discards a legacy objective by id without an active poll', async t => {
    const calls = [];
    const f = await fixture(t, { inputGuardPollMs: 60000, inputGuardCall: async (_agent, _tool, input) => {
        calls.push(input);
        if (input.action === 'prepare') return { id: input.id, state: 'pending' };
        if (input.action === 'discard') return { ok: true };
        throw Error('unexpected action');
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Objective', untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    await f.service.pauseFlow(flow.id);
    await f.service.store.update(flow.id, current => { delete current.quarantine.scanReferences; });
    const id = (await f.service.store.get(flow.id)).quarantine.id;
    clearTimeout(f.service.inputGuardPolls.get(flow.id));
    f.service.inputGuardPolls.delete(flow.id);
    await f.service.terminateFlow(flow.id);
    assert.deepEqual(calls.filter(call => call.action === 'discard'), [{ action: 'discard', id }]);
    assert.equal((await f.service.store.get(flow.id)).quarantine, undefined);
});

// Keeps one verdict per scan until it is discarded, as the real scanner does.
async function scanner(t, { version = 1 } = {}) {
    const { createHash } = await import('node:crypto');
    const { describeScanPolicy, sealScanResult } = await import('../server/roboflow/scan-contract.mjs');
    const pin = process.env.INPUT_GUARD_ANALYSIS_ID;
    t.after(() => pin === undefined ? delete process.env.INPUT_GUARD_ANALYSIS_ID : process.env.INPUT_GUARD_ANALYSIS_ID = pin);
    const analysisId = 'd'.repeat(64);
    if (version === 2) process.env.INPUT_GUARD_ANALYSIS_ID = analysisId;
    else delete process.env.INPUT_GUARD_ANALYSIS_ID;
    const guard = { state: 'unavailable', created: 0, polls: 0, discards: [], jobs: new Map(), busy: false, offline: false, reply: null };
    guard.call = async (_agent, _tool, input) => {
        if (guard.offline) throw Error('Scanner offline');
        if (input.action === 'describe') return describeScanPolicy({ revision: 'technical-editorial-v1', analysisId });
        if (input.action === 'discard') {
            guard.discards.push(input);
            if (!guard.busy) guard.jobs.delete(input.id);
            return { ok: !guard.busy };
        }
        assert.equal(input.action, 'prepare');
        guard.polls++;
        if (guard.reply) return guard.reply(input);
        if (!guard.jobs.has(input.id)) { guard.jobs.set(input.id, guard.state); guard.created++; }
        const state = guard.jobs.get(input.id);
        if (version === 2) return sealScanResult(input.identity, { state, findings: [], pendingChecks: [] });
        const digest = createHash('sha256').update(JSON.stringify({ fields: input.fields, files: input.files })).digest('hex');
        return { id: input.id, digest, state, ...(state === 'passed' && { findings: [] }) };
    };
    return guard;
}
const settle = async service => { while (service.chains.size) await Promise.allSettled(service.chains.values()); };

for (const version of [1, 2]) test(`version ${version}: resuming a run replaces its exhausted Input Guard scan`, async t => {
    const guard = await scanner(t, { version });
    const f = await fixture(t, { inputGuardCall: guard.call });
    await f.service.createWorkflow(graph());
    for (const resume of [flow => f.service.resumeFlow(flow.id), flow => f.service.resumeInstance(flow.id, flow.instances[0].id)]) {
        Object.assign(guard, { state: 'unavailable', created: 0, discards: [] });
        const launched = f.started.length;
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Describe the garden', untrustedObjective: true });
        await settle(f.service);
        const paused = await f.service.store.get(flow.id);
        assert.equal(paused.status, 'paused');
        assert.deepEqual([guard.created, guard.discards.length], [1, 0], 'The first inspection keeps the exhausted scan');
        guard.state = 'passed';
        await resume(paused);
        await settle(f.service);
        assert.equal(guard.created, 2);
        assert.equal(f.started.length, launched + 1);
        assert.equal(JSON.parse(f.started.at(-1).request.task).objective, 'Describe the garden');
        const [reference] = paused.quarantine.scanReferences;
        assert.deepEqual(guard.discards[0], { action: 'discard', ...reference });
        assert.deepEqual((await f.service.store.get(flow.id)).quarantine.scanReferences, []);
    }
});

test('a scanner that keeps failing gets one new set of attempts for each resume', async t => {
    const guard = await scanner(t);
    const f = await fixture(t, { inputGuardCall: guard.call });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Describe the garden', untrustedObjective: true });
    await settle(f.service);
    for (const resumes of [1, 2, 3]) {
        await f.service.resumeFlow(flow.id);
        await settle(f.service);
        assert.deepEqual([guard.created, guard.discards.length], [resumes + 1, resumes]);
        const current = await f.service.store.get(flow.id);
        assert.equal(current.status, 'paused');
        assert.match(current.error, /unavailable. Resume to retry/);
        assert.equal(current.quarantine.scanReferences.length, 1);
    }
    assert.equal(f.started.length, 0);
});

test('polling and restart recovery never replace an exhausted scan', async t => {
    const guard = await scanner(t);
    guard.state = 'pending';
    const f = await fixture(t, { inputGuardPollMs: 5, inputGuardCall: guard.call });
    await f.service.createWorkflow(graph());
    const start = async () => {
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Describe the garden', untrustedObjective: true });
        await settle(f.service);
        return { flow, id: (await f.service.store.get(flow.id)).quarantine.id };
    };
    const status = async flow => (await f.service.store.get(flow.id)).status;
    const polled = await start();
    // A resumed run that is still pending must also be left to the poll.
    await f.service.pauseFlow(polled.flow.id);
    await f.service.resumeFlow(polled.flow.id);
    assert.equal(await status(polled.flow), 'running');
    guard.jobs.set(polled.id, 'unavailable');
    for (let i = 0; i < 200 && await status(polled.flow) === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await status(polled.flow), 'paused');
    const recovered = await start();
    await f.service.close();
    guard.jobs.set(recovered.id, 'unavailable');
    await f.service.initialize();
    assert.equal((await f.service.store.get(recovered.flow.id)).instances[0].systemRecovery, true);
    await f.service.recoverInterruptedFlows();
    await settle(f.service);
    assert.equal(await status(recovered.flow), 'paused');
    assert.deepEqual([guard.created, guard.discards], [2, []]);
});

test('a failed discard on resume keeps the scan reference and the private objective', async t => {
    const guard = await scanner(t, { version: 2 });
    const f = await fixture(t, { inputGuardCall: guard.call });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Describe the garden', untrustedObjective: true });
    await settle(f.service);
    const { quarantine } = await f.service.store.get(flow.id);
    const objective = () => fs.readFile(path.join(f.root, 'quarantine', quarantine.id), 'utf8');
    Object.assign(guard, { state: 'passed', busy: true });
    await f.service.resumeFlow(flow.id);
    const held = await f.service.store.get(flow.id);
    assert.equal(held.status, 'paused');
    assert.deepEqual(held.quarantine, quarantine);
    assert.equal(await objective(), 'Describe the garden');
    assert.deepEqual([guard.created, guard.discards.length, f.started.length], [1, 1, 0]);
    guard.busy = false;
    await f.service.resumeFlow(flow.id);
    await settle(f.service);
    assert.equal(guard.created, 2);
    assert.equal(f.started.length, 1);
});

test('resume keeps the scan when the scanner cannot be reached or its answer is not proven', async t => {
    for (const version of [1, 2]) {
        const guard = await scanner(t, { version });
        const f = await fixture(t, { inputGuardCall: guard.call });
        await f.service.createWorkflow(graph());
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Describe the garden', untrustedObjective: true });
        await settle(f.service);
        const { quarantine } = await f.service.store.get(flow.id);
        for (const change of [
            { offline: true },
            { reply: () => ({ state: 'unavailable', findings: [] }) },
            { reply: input => ({ id: input.id, state: 'unavailable', digest: 'f'.repeat(64) }) },
            { reply: input => ({ ...input.identity, id: input.id, state: 'unavailable', findings: [], pendingChecks: [], resultDigest: 'f'.repeat(64) }) },
        ]) {
            Object.assign(guard, { offline: false, reply: null }, change);
            await f.service.resumeFlow(flow.id);
            const current = await f.service.store.get(flow.id);
            assert.equal(current.status, 'paused');
            assert.deepEqual(current.quarantine, quarantine);
        }
        assert.deepEqual([guard.created, guard.discards, f.started], [1, [], []]);
    }
});

test('Input Guard inspects the exact quarantined objective before any robot receives it', async t => {
    const { createHash } = await import('node:crypto');
    const objective = 'Private submitted workflow text';
    let resolveScan;
    const pending = new Promise(resolve => { resolveScan = resolve; });
    let inspected;
    const inspectedPromise = new Promise(resolve => { inspected = resolve; });
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'prepare') {
            assert.equal(input.fields.objective, objective);
            assert.equal(_agent, 'inputGuardAgent');
            assert.equal(_tool, 'inputGuard_inspect_input');
            return { id: input.id };
        }
        if (input.action === 'inspect') {
            inspected();
            await pending;
            return { state: 'passed', findings: [], digest: createHash('sha256')
                .update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        }
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    await inspectedPromise;
    try {
        assert.equal(flow.graph.tasks[0].name, 'Input Guard');
        assert.equal(f.started.length, 0);
        const snapshot = await f.service.store.get(flow.id);
        assert.equal(JSON.stringify(snapshot).includes(objective), false);
        assert.equal(await fs.readFile(path.join(f.root, 'quarantine', snapshot.quarantine.id), 'utf8'), objective);
    } finally { resolveScan(); }
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.match(f.started[0].request.task, /Private submitted workflow text/);
    const progressed = await f.service.getFlow(flow.id);
    assert.deepEqual(progressed.instances.map(item => item.state), ['completed', 'queued']);
});

test('Input Guard policy defaults to enabled and requires an explicit confirmation to disable it', async t => {
    const f = await fixture(t, { inputGuardCall: async () => { throw Error('Disabled Input Guard was called'); } });
    await f.service.createWorkflow(graph());
    assert.equal(f.service.inputGuard.enabled('example'), true);
    assert.throws(() => f.service.inputGuard.configure('example', { enabled: false }, 'admin'), /Confirm/);
    f.service.inputGuard.configure('example', { enabled: false, confirmed: true }, 'admin');
    const objective = 'Private request with Input Guard disabled';
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.equal(f.started.length, 1);
    assert.equal(JSON.stringify(await f.service.store.get(flow.id)).includes(objective), false);
    assert.equal((await f.service.getFlow(flow.id)).inputGuardEnabled, false);
});

test('Input Guard records deferred queue items across cursors and still dispatches the workflow', async t => {
    const calls = [];
    const cursors = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', undefined];
    const f = await fixture(t, { inputGuardCall: async (agent, tool, input) => {
        assert.equal(agent, 'scriptahubAgent');
        assert.equal(tool, 'workflow_intake_admit');
        const index = calls.push(input.after) - 1;
        return { state: 'passed', cursor: cursors[index], deferred: [1, 2, 0][index], awaitingReview: [0, 1, 2][index],
            reviewItems: index === 0 ? [{ submissionId: cursors[0], state: 'rejected', kind: 'manuscript',
                findings: [{ index: 0, fileName: 'one.pdf', message: 'Password protected' },
                    { index: 1, fileName: '<two>.pdf', message: 'Embedded files' }] }]
                : index === 1 ? [{ submissionId: cursors[1], state: 'review', title: 'Review title',
                    findings: [{ field: 'titles', message: 'Inconclusive classification' }] }] : [] };
    } });
    const inputGuardInput = { agent: 'scriptahubAgent', queue: 'add-books' };
    const created = await f.service.createWorkflow({ ...graph(), inputGuardInput });
    assert.deepEqual(created.inputGuardInput, inputGuardInput);
    const edited = await f.service.updateWorkflow(created.id, { ...graph(), revision: created.revision });
    assert.deepEqual(edited.inputGuardInput, inputGuardInput);
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective: 'Process admitted books' });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    assert.deepEqual(calls, [undefined, ...cursors.slice(0, 2)]);
    const { instances } = await f.service.getFlow(flow.id);
    assert.equal(instances[0].state, 'completed');
    assert.equal(instances[0].inputGuardDeferred, 3);
    assert.equal(instances[0].inputGuardAwaitingReview, 3);
    assert.equal(instances[0].inputGuardRejected, 1);
    const { inputGuardSummaries } = await import('../server/roboflow/inputGuard-report.mjs');
    const stored = await f.service.store.get(flow.id);
    assert.doesNotMatch(JSON.stringify(stored.inputGuardIntakeReviewItems), /one[.]pdf|two[.]pdf|Review title/);
    const report = admin => inputGuardSummaries(stored, instances[0], admin);
    assert.doesNotMatch(JSON.stringify(await report(false)), /one.pdf|Review title/);
    const { summaries } = await report(true);
    assert.ok(summaries.every(item => item.plainText));
    assert.match(summaries.at(-2).text, /Rejected.*Manuscript.*Attachment 1 · Password protected.*Attachment 2 · Embedded files/s);
    assert.match(summaries.at(-1).text, /Needs review · Submission.*22222222-2222-4222-8222-222222222222.*titles · Inconclusive classification/s);
    assert.doesNotMatch(JSON.stringify(await f.service.getFlow(flow.id)), /one.pdf|Review title/);
    assert.equal(f.started.length, 1);
});

test('Input Guard review excerpts are private, digest-bound and cleared when terminating', async t => {
    const objective = 'Private text including <em>flagged wording</em>';
    const { createHash } = await import('node:crypto');
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        const { action } = input;
        if (action === 'prepare') return { id: input.id };
        if (action === 'inspect') return { state: 'review', findings: [{ field: 'objective', state: 'review', reason: 'graphic_violence',
            range: { start: 27, end: 42 } }], digest: createHash('sha256')
            .update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const stored = await f.service.store.get(flow.id);
    assert.equal(stored.status, 'paused');
    assert.ok(!JSON.stringify(stored).includes(objective));
    const review = async () => (await f.service.getFlow(flow.id, { includeInputGuardContext: true })).inputGuardReview;
    assert.deepEqual((await review()).excerpts, [{ field: 'objective', reason: 'graphic_violence', excerpt: objective }]);
    for (const view of [await f.service.getFlow(flow.id), ...(await f.service.listFlows())]) {
        assert.equal(view.inputGuardReview.excerpts, undefined);
        assert.equal(view.inputGuardReviewRanges, undefined);
        assert.equal(view.quarantine, undefined);
    }
    const filename = path.join(f.root, 'quarantine', stored.quarantine.id);
    await fs.writeFile(filename, 'Changed content');
    assert.equal((await review()).excerpts, undefined);
    const guard = f.service.inputGuard;
    const discard = guard.discard.bind(guard);
    guard.discard = async () => { throw Object.assign(Error('Try again'), { code: 'EBUSY' }); };
    await f.service.terminateFlow(flow.id);
    assert.deepEqual((await f.service.store.get(flow.id)).quarantine, stored.quarantine);
    assert.equal((await review()).status, 'cancelled');
    assert.equal((await review()).excerpts, undefined);
    assert.equal((await f.service.store.get(flow.id)).inputGuardReviewRanges, undefined);
    guard.discard = discard;
    await f.service.terminateFlow(flow.id);
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
    assert.equal((await f.service.store.get(flow.id)).quarantine, undefined);
    assert.equal(f.started.length, 0);
});

test('Input Guard shows the quarantined objective only to admins when a classifier gives no range', async t => {
    const objective = 'Private text including <em>user markup</em>';
    const { createHash } = await import('node:crypto');
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        const { action } = input;
        if (action === 'prepare') return { id: input.id };
        if (action === 'inspect') return { state: 'review', findings: [{ field: 'objective', state: 'review', reason: 'classification-uncertain' }],
            digest: createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const adminView = await f.service.getFlow(flow.id, { includeInputGuardContext: true });
    assert.equal(adminView.inputGuardReview.objective, objective);
    assert.deepEqual(adminView.inputGuardReview.excerpts, []);
    assert.equal((await f.service.getFlow(flow.id)).inputGuardReview.objective, undefined);
    assert.equal((await f.service.store.get(flow.id)).inputGuardReview.objective, undefined);
    await fs.writeFile(path.join(f.root, 'quarantine', (await f.service.store.get(flow.id)).quarantine.id), 'Changed content');
    assert.equal((await f.service.getFlow(flow.id, { includeInputGuardContext: true })).inputGuardReview.objective, undefined);
    await assert.rejects(() => f.service.reviewInputGuard(flow.id, 'approve', 'admin'));
});

test('Input Guard preserves administrator overrides stored before the rename', async t => {
    const f = await fixture(t);
    f.service.database.db.exec(`CREATE TABLE workflow_watchdog_disabled (
        workflow_id TEXT PRIMARY KEY, actor TEXT NOT NULL, changed_at TEXT NOT NULL);
        INSERT INTO workflow_watchdog_disabled VALUES ('example', 'admin', '2026-12-11T00:00:00Z');
        CREATE TABLE workflow_security_firewall_disabled (
            workflow_id TEXT PRIMARY KEY, actor TEXT NOT NULL, changed_at TEXT NOT NULL);
        INSERT INTO workflow_security_firewall_disabled VALUES ('book', 'operator', '2026-12-14T00:00:00Z');`);
    f.service.database.close();
    assert.equal(f.service.inputGuard.enabled('book'), false);
    assert.equal(f.service.database.db.prepare("SELECT actor FROM workflow_input_guard_disabled WHERE workflow_id='book'").get().actor, 'operator');
    f.service.inputGuard.configure('book', { enabled: true }, 'operator');
    f.service.database.close();
    assert.equal(f.service.inputGuard.enabled('example'), false);
    assert.equal(f.service.database.db.prepare("SELECT actor FROM workflow_input_guard_disabled WHERE workflow_id='example'").get().actor, 'admin');
    assert.equal(f.service.database.db.prepare("SELECT name FROM sqlite_schema WHERE name='workflow_watchdog_disabled'").get(), undefined);
    assert.equal(f.service.inputGuard.enabled('book'), true);
});

test('a pending review can continue from a workflow snapshot saved before the rename', async t => {
    const { createHash } = await import('node:crypto');
    const objective = 'Private text containing an editorial signal';
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'prepare') return { id: input.id };
        if (input.action === 'inspect') return { state: 'review', findings: [{ field: 'objective', state: 'review', reason: 'graphic_violence' }],
            digest: createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
    while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    const stored = await f.service.store.get(flow.id);
    stored.watchdogReview = stored.inputGuardReview;
    delete stored.watchdogReview.reviewId;
    delete stored.watchdogReview.version;
    delete stored.watchdogReview.resultDigest;
    stored.watchdogEnabled = stored.inputGuardEnabled;
    delete stored.inputGuardReview;
    delete stored.inputGuardEnabled;
    stored.graph.entryTaskId = 'roboflow-watchdog';
    Object.assign(stored.graph.tasks[0], { id: 'roboflow-watchdog', kind: 'watchdog', name: 'Watchdog' });
    Object.assign(stored.graph.edges[0], { id: 'roboflow-watchdog-pass', sourceTaskId: 'roboflow-watchdog' });
    stored.instances[0].taskId = 'roboflow-watchdog';
    f.service.database.transaction(() => f.service.store.saveSync(stored));
    const pending = await f.service.getFlow(flow.id);
    assert.equal(pending.status, 'paused');
    assert.equal(pending.inputGuardReview.status, 'pending');
    assert.equal(pending.graph.entryTaskId, '_roboflow-input-guard');
    assert.equal(pending.instances[0].id, stored.instances[0].id);
    assert.equal(f.started.length, 0);
    await assert.rejects(() => f.service.resumeFlow(flow.id), /Input Guard review/);
    const legacy = await f.service.getFlow(flow.id, { includeInputGuardContext: true });
    assert.equal(legacy.inputGuardReview.recheckRequired, true);
    assert.equal((await f.service.store.get(flow.id)).revision, pending.revision);
    await f.service.reviewInputGuard(flow.id, 'recheck', 'admin');
    const review = (await f.service.getFlow(flow.id, { includeInputGuardContext: true })).inputGuardReview;
    assert.ok(review.reviewId);
    await assert.rejects(() => f.service.reviewInputGuard(flow.id, 'recheck', 'admin'), { statusCode: 409 });
    await f.service.reviewInputGuard(flow.id, 'approve', 'admin', review.reviewId);
    assert.equal(f.started.length, 1);
    await assert.rejects(() => f.service.reviewInputGuard(flow.id, 'approve', 'admin', review.reviewId), { statusCode: 409 });
});

test('objective review decisions require the current binding and intact bytes', async t => {
    const { createHash } = await import('node:crypto');
    const objective = 'An objective requiring editorial review';
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'prepare') return { id: input.id };
        if (input.action === 'inspect') return { state: 'review', findings: [{ field: 'objective', state: 'review', reason: 'graphic_violence' }],
            digest: createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    for (const decision of ['approve', 'reject']) {
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        const before = await f.service.store.get(flow.id);
        const binding = (await f.service.getFlow(flow.id, { includeInputGuardContext: true })).inputGuardReview.reviewId;
        for (const invalidBinding of [undefined, 'wrong']) {
            await assert.rejects(() => f.service.reviewInputGuard(flow.id, decision, 'admin', invalidBinding), { statusCode: 409 });
            assert.deepEqual((await f.service.store.get(flow.id)).inputGuardReview, before.inputGuardReview);
        }
        assert.equal((await f.service.getFlow(flow.id)).inputGuardReview.reviewId, undefined);
        assert.equal((await f.service.listFlows()).find(item => item.id === flow.id).inputGuardReview.reviewId, undefined);
        const filename = path.join(f.root, 'quarantine', before.quarantine.id);
        await fs.writeFile(filename, 'Changed objective');
        await assert.rejects(() => f.service.reviewInputGuard(flow.id, decision, 'admin', binding), { statusCode: 409 });
        assert.deepEqual((await f.service.store.get(flow.id)).inputGuardReview, before.inputGuardReview);
        await fs.writeFile(filename, objective);
        await f.service.reviewInputGuard(flow.id, decision, 'admin', binding);
        assert.equal((await f.service.store.get(flow.id)).inputGuardReview.status, decision === 'approve' ? 'approved' : 'rejected');
        await assert.rejects(() => f.service.reviewInputGuard(flow.id, decision, 'admin', binding), { statusCode: 409 });
    }
});

test('legacy unbound reviews recover through a fresh objective scan', async t => {
    const { createHash } = await import('node:crypto');
    const objective = 'Legacy review objective';
    let outcome = 'review';
    const f = await fixture(t, { inputGuardCall: async (_agent, _tool, input) => {
        if (input.action === 'prepare') return { id: input.id };
        if (input.action === 'inspect') {
            if (outcome === 'unavailable') throw Error('offline');
            return { state: outcome, findings: outcome === 'review' ? [{ field: 'objective', state: 'review', reason: 'graphic_violence' }]
                : outcome === 'rejected' ? [{ field: 'objective', state: 'rejected', reason: 'control-characters' }] : [],
                digest: createHash('sha256').update(JSON.stringify({ fields: { objective }, files: [] })).digest('hex') };
        }
        return { ok: true };
    } });
    await f.service.createWorkflow(graph());
    for (const [legacy, scan] of [['approved', 'review'], ['pending', 'passed'], ['pending', 'rejected'], ['pending', 'unavailable']]) {
        outcome = 'review';
        const flow = await f.service.startFlow({ workflowTypeId: 'example', folder: f.root, objective, untrustedObjective: true });
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        await f.service.store.update(flow.id, current => {
            current.inputGuardReview.status = legacy;
            delete current.inputGuardReview.reviewId;
            delete current.inputGuardReview.version;
            delete current.inputGuardReview.resultDigest;
        });
        outcome = scan;
        const count = f.started.length;
        if (legacy === 'pending') {
            const view = await f.service.getFlow(flow.id, { includeInputGuardContext: true });
            assert.equal(view.inputGuardReview.recheckRequired, true);
            assert.equal(await fs.readFile(path.join(f.root, 'quarantine', (await f.service.store.get(flow.id)).quarantine.id), 'utf8'), objective);
            await f.service.reviewInputGuard(flow.id, 'recheck', 'admin');
        } else await f.service.resumeFlow(flow.id);
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        const after = await f.service.store.get(flow.id);
        if (scan === 'review') {
            assert.equal(after.inputGuardReview.status, 'pending');
            assert.ok(after.inputGuardReview.reviewId);
            assert.equal(f.started.length, count);
        } else if (scan === 'passed') assert.equal(f.started.length, count + 1);
        else {
            assert.equal(f.started.length, count);
            assert.equal(after.status, scan === 'rejected' ? 'failed' : 'paused');
        }
    }
});

test('Input Guard restores a private review and deferred counts without changing its decision identity', async t => {
    const f = await fixture(t);
    const provider = { agent: 'scriptahubAgent', queue: 'add-books' };
    const prior = 'roboflow-security-firewall';
    assert.doesNotThrow(() => normalizeWorkflow({ ...graph(), tasks: [...graph().tasks, task('roboflow-input-guard')] }));
    assert.throws(() => normalizeWorkflow({ ...graph(), tasks: [...graph().tasks, task('_roboflow-input-guard')] }));
    const old = {
        id: 'legacy', status: 'paused', revision: 3, securityFirewallInput: provider, securityFirewallEnabled: true,
        securityFirewallReview: { reviewId: 'private-id', status: 'pending', instanceId: 'existing-step' },
        securityFirewallReviewRanges: [{ start: 5, end: 15 }],
        securityFirewallIntakeReviewItems: [{ id: 'private-item' }],
        graph: { ...graph(), entryTaskId: prior, securityFirewallInput: provider, layout: { [prior]: { x: 1, y: 2 } } },
        instances: [{ id: 'existing-step', taskId: prior, sequence: 0, securityFirewallDeferred: 2,
            securityFirewallAwaitingReview: 3, securityFirewallRejected: 1 }],
    };
    // Both names were valid user-defined IDs before this upgrade.
    old.graph.tasks.push(task('roboflow-input-guard'));
    old.graph.edges.push({ id: 'roboflow-input-guard-pass', sourceTaskId: 'b', targetTaskId: 'roboflow-input-guard' });
    old.graph.tasks.unshift({ id: prior, name: 'securityFirewall', kind: 'securityFirewall' });
    old.graph.edges.unshift({ id: prior + '-pass', sourceTaskId: prior, targetTaskId: 'a' });
    f.service.database.transaction(() => f.service.store.saveSync(old));
    const restored = await f.service.store.get(old.id);
    assert.deepEqual(normalizeWorkflow({ ...graph(), securityFirewallInput: provider }).inputGuardInput, provider);
    assert.equal(restored.graph.tasks.at(-1).id, 'roboflow-input-guard');
    assert.equal(restored.graph.edges.at(-1).targetTaskId, 'roboflow-input-guard');
    assert.equal(new Set(restored.graph.tasks.map(task => task.id)).size, restored.graph.tasks.length);
    assert.equal(new Set(restored.graph.edges.map(edge => edge.id)).size, restored.graph.edges.length);
    assert.deepEqual(restored.inputGuardInput, provider);
    assert.deepEqual(restored.graph.inputGuardInput, provider);
    assert.equal(restored.inputGuardEnabled, true);
    assert.deepEqual(restored.inputGuardReview, old.securityFirewallReview);
    assert.deepEqual(restored.inputGuardReviewRanges, old.securityFirewallReviewRanges);
    assert.deepEqual(restored.inputGuardIntakeReviewItems, old.securityFirewallIntakeReviewItems);
    assert.deepEqual(restored.graph.layout['_roboflow-input-guard'], { x: 1, y: 2 });
    assert.equal(restored.graph.entryTaskId, '_roboflow-input-guard');
    assert.equal(restored.graph.tasks[0].kind, 'inputGuard');
    assert.equal(restored.graph.edges[0].id, '_roboflow-input-guard-pass');
    assert.equal(restored.graph.edges[0].sourceTaskId, restored.graph.entryTaskId);
    assert.deepEqual(restored.instances[0], { id: 'existing-step', taskId: restored.graph.entryTaskId, sequence: 0,
        inputGuardDeferred: 2, inputGuardAwaitingReview: 3, inputGuardRejected: 1 });
    f.service.database.transaction(() => f.service.store.saveSync(restored));
    assert.deepEqual(await f.service.store.get(old.id), restored);
    assert.doesNotMatch(JSON.stringify(restored), /securityFirewall|roboflow-security-firewall/);
});
