import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RoboFlowService } from '../server/roboflow/roboflow-service.mjs';

const definition = { id: 'scheduled', name: 'Scheduled work', description: 'Scheduled work', entryTaskId: 'one', tasks: [{ id: 'one', name: 'Work', executionType: 'terminal', prompt: 'Run the objective', skillsets: [] }], edges: [] };
async function fixture(t, scan = () => ({ state: 'passed', findings: [] })) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-scheduler-')));
    let now = Date.parse('2026-10-09T07:00:00Z');
    const robot = { id: 'default-id', name: 'default', codingAgents: ['opencode'] }, started = [], resumed = [];
    const runtimeManager = { resolveCwd: async folder => { if (!folder.startsWith(root)) throw new Error('Folder outside workspace'); return folder; },
        startTask: (robot, type, request) => { started.push(request); return { taskId: request.runtimeTaskId }; }, stopTask() {},
        resumeTask: (_robot, taskId, _prompt, options) => {
            resumed.push({ taskId, nextTaskId: options.runtimeTaskId });
            return { taskId: options.runtimeTaskId };
        } };
    const inputs = new Map();
    const inputGuardCall = async (_agent, _tool, input) => {
        if (input.action === 'prepare') {
            const { id } = input;
            assert.match(id, /^[a-f0-9-]{36}$/);
            inputs.set(id, { fields: input.fields, files: input.files });
            return { id };
        }
        if (input.action === 'discard') return { ok: inputs.delete(input.id) };
        const payload = inputs.get(input.id);
        const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
        return { ...scan(payload.fields.objective), digest };
    };
    const service = new RoboFlowService({ databaseFile: path.join(root, 'roboflow.sqlite'), workspaceRoot: root,
        robotStore: { list: async () => [robot], get: async () => robot, getDefault: async () => robot }, runtimeManager,
        skillsets: { repositoriesClient: { listRepositories: async () => [{ name: 'DocumentationSkills', source: root, origin: 'local' }] }, start: async (robot, input, enqueue) => enqueue(robot) },
        scheduleNow: () => now, schedulePollMs: 2147480000, inputGuardCall });
    const launch = service.scheduler.startFlow;
    service.scheduler.startFlow = async (...args) => {
        const flow = await launch(...args);
        await service.chains.get(flow.id);
        return service.getFlow(flow.id);
    };
    await service.initialize(); await service.presetReady; await service.createWorkflow(definition); service.scheduler.start();
    t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
    const create = (extra = {}) => service.saveSchedule({ workflowTypeId: 'scheduled', folder: root, objective: 'Write the report', timing: { kind: 'interval', everyMinutes: 60 }, ...extra }, 'admin');
    return { service, root, started, resumed, create, advance: minutes => { now += minutes * 60000; }, now: () => now };
}
test('durable Cron jobs create ordinary workflow snapshots and do not launch twice on concurrent ticks', async t => {
    const f = await fixture(t), job = await f.create();
    assert.equal(job.nextRunAt, '2026-10-09T08:00:00.000Z'); assert.equal(job.createdBy, 'admin'); assert.equal(job.pendingLaunch, undefined);
    await f.service.scheduler.tick(); assert.equal(f.started.length, 0);
    f.advance(60); await Promise.all([f.service.scheduler.tick(), f.service.scheduler.tick()]);
    assert.equal(f.started.length, 1);
    const current = (await f.service.listSchedules())[0], flow = await f.service.store.get(current.lastFlowId);
    assert.equal(current.lastOutcome, 'started'); assert.equal(current.lastFlowStatus, 'running');
    assert.equal(flow.scheduleId, job.id); assert.equal(flow.scheduledAt, '2026-10-09T08:00:00.000Z'); assert.equal(flow.createdBy, 'admin');
    assert.equal(flow.graph.id, 'scheduled');
    assert.equal(await f.service.inputGuard.objective(flow.quarantine), 'Write the report');
    assert.equal(path.dirname(flow.folder), f.root);
    assert.equal(path.basename(flow.folder), `scheduled-${job.id.slice(5, 13)}`);
    assert.equal(f.started[0].cwd, flow.folder);
    assert.equal(current.nextRunAt, '2026-10-09T09:00:00.000Z');
});
test('scheduled and Run now objectives reach Input Guard before the robot', async t => {
    const inspected = [];
    const f = await fixture(t, objective => {
        inspected.push(objective);
        return { state: 'rejected', findings: [{ field: 'objective', state: 'rejected', reason: 'control-characters' }] };
    });
    const job = await f.create({ objective: 'Submitted objective', untrustedObjective: false });
    f.advance(60);
    await f.service.scheduler.tick();
    const saved = f.service.schedules.getSync(job.id);
    const flow = await f.service.store.get(saved.lastFlowId);
    assert.equal(flow.status, 'failed');
    assert.equal(flow.instances[0].taskId, '_roboflow-input-guard');
    assert.doesNotMatch(JSON.stringify(flow), /Submitted objective/);
    const manual = await f.service.runScheduleNow(job.id, saved.revision, 'admin');
    assert.equal(manual.flow.status, 'failed');
    assert.deepEqual(inspected, ['Submitted objective', 'Submitted objective']);
    assert.equal(f.started.length, 0);
});
test('a Cron job retries an exhausted objective scan once per slot', async t => {
    const f = await fixture(t);
    // Each prepared scan keeps its verdict until it is discarded.
    let verdict = 'unavailable', scans = 0, discards = 0;
    const jobs = new Map();
    f.service.inputGuard.call = async (_agent, _tool, input) => {
        if (input.action === 'discard') { discards++; return { ok: jobs.delete(input.id) }; }
        if (!jobs.has(input.id)) { jobs.set(input.id, verdict); scans++; }
        const digest = createHash('sha256').update(JSON.stringify({ fields: input.fields, files: input.files })).digest('hex');
        return { id: input.id, digest, state: jobs.get(input.id), findings: [] };
    };
    const job = await f.create();
    const slot = async () => {
        f.advance(60);
        for (let i = 0; i < 5; i++) await f.service.scheduler.tick();
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
        return f.service.store.get(f.service.schedules.getSync(job.id).lastFlowId);
    };
    const first = await slot();
    assert.equal(first.status, 'paused');
    assert.deepEqual([scans, discards], [1, 0]);
    for (const resumes of [1, 2]) {
        const current = await slot();
        assert.equal(current.id, first.id);
        assert.equal(current.status, 'paused');
        assert.deepEqual([scans, discards], [resumes + 1, resumes]);
    }
    assert.equal(f.started.length, 0);
    verdict = 'passed';
    assert.equal((await slot()).id, first.id);
    assert.equal(scans, 4);
    assert.equal(f.started.length, 1);
});
test('cron resumes an explicitly paused attempt on the next slot', async t => {
    const f = await fixture(t); await f.create(); f.advance(60); await f.service.scheduler.tick();
    const job = (await f.service.listSchedules())[0], originalTask = f.started[0].runtimeTaskId;
    const finish = async (taskId, state, error) => {
        f.service.onRuntimeTaskEvent({kind:'terminal', taskId, state, error});
        while (f.service.chains.size) await Promise.allSettled(f.service.chains.values());
    };
    f.advance(60); await f.service.scheduler.tick();
    assert.equal(f.started.length, 1);
    const [skipped] = await f.service.listSchedules();
    assert.equal(skipped.lastOutcome, 'skipped');
    assert.equal(job.lastRunAt, f.service.store.getSync(job.lastFlowId).createdAt);
    assert.equal(skipped.lastRunAt, job.lastRunAt);
    assert.notEqual(skipped.lastAttemptAt, job.lastAttemptAt);

    const limit = 'Task paused by user';
    await f.service.store.update(job.lastFlowId, flow => { flow.instances.at(-1).startedAt = new Date(f.now()).toISOString(); });
    await finish(originalTask, 'paused', limit);
    const paused = await f.service.store.get(job.lastFlowId);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.instances.at(-1).error, limit);
    f.advance(60); await Promise.all([f.service.scheduler.tick(), f.service.scheduler.tick()]);
    const continued = await f.service.store.get(job.lastFlowId);
    assert.equal(continued.status, 'running');
    assert.equal(continued.instances.at(-1).id, paused.instances.at(-1).id);
    assert.equal(continued.instances.at(-1).runtimeTaskId, f.resumed[0].nextTaskId);
    assert.equal(f.resumed[0].taskId, originalTask);
    assert.equal(f.resumed.length, 1);
    assert.equal(f.started.length, 1);
    assert.equal((await f.service.listSchedules())[0].lastFlowId, job.lastFlowId);

    await finish(f.resumed[0].nextTaskId, 'failed', 'ALA exited with 1: ALA execution failed (5): invalid task');
    assert.equal((await f.service.store.get(job.lastFlowId)).status, 'failed');
    f.advance(60); await f.service.scheduler.tick();
    assert.equal(f.started.length, 2);
});
test('Run now resumes a manual pause and leaves pending human input in place', async t => {
    const f = await fixture(t);
    const job = await f.create();
    const first = await f.service.runScheduleNow(job.id, job.revision, 'admin');
    await f.service.store.update(first.flow.id, flow => { flow.instances.at(-1).startedAt = new Date(f.now()).toISOString(); });
    await f.service.pauseFlow(first.flow.id);
    const result = await f.service.runScheduleNow(job.id, first.schedule.revision, 'admin');
    assert.equal(result.flow.id, first.flow.id);
    assert.equal(f.resumed.length, 1);
    assert.equal(f.started.length, 1);

    await f.service.store.update(first.flow.id, flow => {
        flow.status = 'paused';
        flow.instances.at(-1).state = 'paused';
        flow.humanInput = {status:'pending'};
    });
    f.advance(60); await f.service.scheduler.tick();
    assert.equal((await f.service.store.get(first.flow.id)).status, 'paused');
    assert.equal(f.resumed.length, 1);
    assert.equal(f.started.length, 1);
});
test('disable, optimistic editing and removal preserve a previously started workflow', async t => {
    const f = await fixture(t), original = await f.create(); f.advance(60); await f.service.scheduler.tick();
    const disabled = await f.service.saveSchedule({ revision: original.revision, enabled: false }, 'other-admin', original.id);
    assert.equal(disabled.nextRunAt, null); assert.equal(disabled.createdBy, 'admin'); assert.equal(disabled.updatedBy, 'other-admin');
    await assert.rejects(f.service.saveSchedule({ revision: original.revision, enabled: true }, 'admin', original.id), /changed/);
    f.advance(120); await f.service.scheduler.tick(); assert.equal(f.started.length, 1);
    const enabled = await f.service.saveSchedule({ revision: disabled.revision, enabled: true }, 'admin', original.id);
    assert.equal(enabled.nextRunAt, '2026-10-09T11:00:00.000Z');
    await f.service.deleteSchedule(original.id); assert.equal((await f.service.listSchedules()).length, 0);
    assert.equal((await f.service.store.get(enabled.lastFlowId)).status, 'running');
});
test('restart retains jobs and skips missed slots without retrying an interrupted launch', async t => {
    const f = await fixture(t), job = await f.create();
    f.service.schedules.saveSync({ ...f.service.schedules.getSync(job.id), pendingLaunch: { token: 'interrupted', scheduledAt: job.nextRunAt } });
    f.advance(190); await f.service.scheduler.close(); f.service.database.close(); f.service.database.initialize(); f.service.scheduler.initialize(); f.service.scheduler.start();
    const restored = (await f.service.listSchedules())[0];
    assert.equal(restored.id, job.id); assert.equal(restored.lastOutcome, 'failed'); assert.match(restored.lastError, /interrupted/);
    assert.equal(restored.nextRunAt, '2026-10-09T11:00:00.000Z'); await f.service.scheduler.tick(); assert.equal(f.started.length, 0);
});
test('folder failures are recorded once per slot without a retry loop', async t => {
    const f = await fixture(t); await f.create(); f.service.runtimeManager.resolveCwd = async () => { throw new Error('Working folder unavailable'); };
    f.advance(60); await f.service.scheduler.tick(); await f.service.scheduler.tick();
    const job = (await f.service.listSchedules())[0]; assert.equal(job.lastOutcome, 'failed'); assert.match(job.lastError, /unavailable/);
    assert.equal(job.nextRunAt, '2026-10-09T09:00:00.000Z'); assert.equal(f.started.length, 0);
});
test('editing, disabling or deleting a claimed job cancels its launch and rolls back the run record', async t => {
    for (const operation of ['edit', 'disable', 'delete']) {
        const f = await fixture(t), job = await f.create();
        let release, reached, blocked = false; const waiting = new Promise(resolve => { reached = resolve; });
        f.service.runtimeManager.resolveCwd = async () => {
            if (blocked) return f.root;
            blocked = true; reached(); return new Promise(resolve => { release = () => resolve(f.root); });
        };
        f.advance(60); const tick = f.service.scheduler.tick(); await waiting;
        if (operation === 'delete') await f.service.deleteSchedule(job.id);
        else await f.service.saveSchedule({ revision: job.revision, ...(operation === 'disable' ? { enabled: false } : { objective: 'Edited before launch' }) }, 'admin', job.id);
        release(); await tick;
        assert.equal(f.started.length, 0, operation); assert.equal((await f.service.store.list()).length, 0, operation);
        assert.equal((await fs.readdir(f.root)).filter(name => name.startsWith('scheduled-')).length, 0, operation);
    }
});

test('scheduled and manual runs of a Cron job share its job folder and see earlier work', async t => {
    const f = await fixture(t), job = await f.create({ folder: '' });
    assert.equal(job.folder, path.join(f.root, 'workflow-runs'));
    assert.equal(job.folderLabel, 'workflow-runs');
    const manual = (await f.service.runScheduleNow(job.id, job.revision, 'runner')).flow;
    assert.equal(manual.folder, path.join(job.folder, `scheduled-${job.id.slice(5, 13)}`));
    assert.equal((await f.service.listSchedules())[0].jobFolder, path.basename(manual.folder));
    assert.equal(f.started[0].cwd, manual.folder);
    await fs.writeFile(path.join(manual.folder, 'report.md'), 'First run');
    await f.service.store.update(manual.id, flow => { flow.status = 'completed'; });
    f.advance(60); await f.service.scheduler.tick();
    const current = (await f.service.listSchedules())[0], scheduled = await f.service.store.get(current.lastFlowId);
    assert.equal(scheduled.folder, manual.folder);
    assert.equal(f.started[1].cwd, scheduled.folder);
    assert.equal(await fs.readFile(path.join(manual.folder, 'report.md'), 'utf8'), 'First run');
    assert.equal(current.folder, job.folder);
});

test('legacy default jobs use workflow-runs for future attempts without migrating history or read-time records', async t => {
    const f = await fixture(t), job = await f.create(), legacy = path.join(f.root, 'cron-jobs-results');
    await fs.mkdir(legacy); await fs.writeFile(path.join(legacy, 'old.md'), 'Keep old results');
    const stored = { ...f.service.schedules.getSync(job.id), folder: legacy };
    f.service.schedules.saveSync(stored);
    const presented = (await f.service.listSchedules())[0];
    assert.equal(presented.folder, path.join(f.root, 'workflow-runs')); assert.equal(presented.folderLabel, 'workflow-runs');
    assert.deepEqual(f.service.schedules.getSync(job.id), stored);
    const flow = (await f.service.runScheduleNow(job.id, job.revision, 'runner')).flow;
    assert.equal(path.dirname(flow.folder), path.join(f.root, 'workflow-runs'));
    assert.equal(await fs.readFile(path.join(legacy, 'old.md'), 'utf8'), 'Keep old results');
});
test('schedule references prevent workflow deletion and each future run uses the latest workflow definition', async t => {
    const f = await fixture(t), job = await f.create();
    await assert.rejects(f.service.deleteWorkflow('scheduled'), /Cron jobs/);
    const workflow = await f.service.registry.get('scheduled'); await f.service.updateWorkflow('scheduled', { ...workflow, name: 'Revised work' });
    f.advance(60); await f.service.scheduler.tick();
    assert.equal((await f.service.store.get((await f.service.listSchedules())[0].lastFlowId)).graph.name, 'Revised work');
    await f.service.deleteSchedule(job.id); assert.equal(await f.service.deleteWorkflow('scheduled'), true);
});
test('invalid input, unavailable workflows and mode mismatches do not create jobs', async t => {
    const f = await fixture(t);
    for (const extra of [{ objective: null }, { folder: '/outside' }, { workflowTypeId: 'missing' }, { enabled: 'yes' }, { executionType: 'browser' }, { timing: { kind: 'daily', times: ['27:00'], timeZone: 'UTC' } }]) await assert.rejects(f.create(extra));
    await assert.rejects(f.create({ workflowTypeId: 'default' }), /Execution mode/);
    const job = await f.create({ workflowTypeId: 'default', executionType: 'browser' }); assert.equal(job.executionType, 'browser');
    const changed = await f.service.saveSchedule({ revision: job.revision, workflowTypeId: 'scheduled' }, 'admin', job.id); assert.equal(changed.executionType, undefined);
});
test('Cron jobs inherit the current workflow objective while explicit legacy overrides stay unchanged', async t => {
    const f = await fixture(t);
    const inherited = await f.create({ objective: '' }); assert.equal(inherited.objective, '');
    assert.equal(inherited.effectiveObjective, (await f.service.registry.get('scheduled')).defaultObjective);
    const explicit = await f.create({ name: 'Explicit job', objective: 'Keep this request' });
    const previous = await f.service.registry.get('scheduled');
    await f.service.updateWorkflow('scheduled', { ...previous, defaultObjective: 'Produce the revised daily report' });
    f.advance(60); await f.service.scheduler.tick();
    const jobs = await f.service.listSchedules();
    assert.equal(jobs.find(job => job.id === inherited.id).effectiveObjective, 'Produce the revised daily report');
    assert.equal(jobs.find(job => job.id === explicit.id).effectiveObjective, 'Keep this request');
    assert.equal((await f.service.store.get(jobs.find(job => job.id === inherited.id).lastFlowId)).objective, 'Produce the revised daily report');
    const explicitRun = await f.service.store.get(jobs.find(job => job.id === explicit.id).lastFlowId);
    assert.equal(await f.service.inputGuard.objective(explicitRun.quarantine), 'Keep this request');
    await assert.rejects(f.create({ workflowTypeId: 'default', executionType: 'terminal', objective: '' }), /explicit objective/);
    await assert.rejects(f.create({ workflowTypeId: 'code-development', objective: '' }), /explicit objective/);
});
test('Cron titles follow workflow renames unless overridden, and editing a title keeps the slot', async t => {
    const f = await fixture(t), job = await f.create();
    assert.equal(job.title, definition.name);
    assert.equal(job.lastRunAt, null);
    const change = (current, input) => f.service.saveSchedule({ revision: current.revision, ...input }, 'admin', job.id);
    for (const title of [false, 'a'.repeat(161)]) await assert.rejects(change(job, { title }), /title/);
    const custom = await change(job, { title: '   Morning review   ' });
    assert.equal(custom.title, 'Morning review');
    assert.equal(custom.nextRunAt, job.nextRunAt);
    const workflow = await f.service.registry.get('scheduled');
    await f.service.updateWorkflow('scheduled', { ...workflow, name: 'Renamed' });
    const disabled = await change(custom, { enabled: false });
    assert.equal(disabled.title, 'Morning review');
    assert.equal(disabled.workflowName, 'Renamed');
    const reset = await change(disabled, { title: ' ' });
    assert.equal(reset.title, 'Renamed');
    await f.service.updateWorkflow('scheduled', { ...await f.service.registry.get('scheduled'), name: 'Latest' });
    assert.equal((await f.service.listSchedules())[0].title, 'Latest');
});
test('names are unnecessary and legacy named jobs keep their identity, schedule and history', async t => {
    const f = await fixture(t), job = await f.create();
    assert.equal(Object.hasOwn(job, 'name'), false);
    assert.equal(Object.hasOwn(f.service.schedules.getSync(job.id), 'name'), false);
    const record = f.service.schedules.getSync(job.id); delete record.title; record.name = 'Legacy display name'; record.lastFlowId = 'historical-flow';
    f.service.schedules.saveSync(record);
    const listed = (await f.service.listSchedules())[0];
    assert.equal(listed.title, definition.name);
    assert.equal(Object.hasOwn(listed, 'name'), false); assert.equal(listed.lastFlowId, 'historical-flow');
    assert.equal(f.service.schedules.getSync(job.id).name, 'Legacy display name');
    const edited = await f.service.saveSchedule({ revision: job.revision, name: 'Ignored legacy input' }, 'admin', job.id);
    assert.equal(edited.id, job.id); assert.equal(edited.nextRunAt, job.nextRunAt); assert.deepEqual(edited.timing, job.timing);
    assert.equal(edited.lastFlowId, 'historical-flow'); assert.equal(edited.objective, job.objective);
    assert.equal(Object.hasOwn(f.service.schedules.getSync(job.id), 'name'), false);
});
test('daily scheduled jobs launch at the selected local time and disabling before that time prevents execution', async t => {
    const f = await fixture(t), job = await f.create({ timing: { kind: 'daily', times: ['12:00', '18:00'], timeZone: 'Europe/Bucharest' } });
    assert.equal(job.nextRunAt, '2026-10-09T09:00:00.000Z'); f.advance(120); await f.service.scheduler.tick(); assert.equal(f.started.length, 1);
    assert.equal((await f.service.listSchedules())[0].nextRunAt, '2026-10-09T15:00:00.000Z');
    await f.service.saveSchedule({ revision: job.revision, enabled: false }, 'admin', job.id);
    await f.service.store.update((await f.service.listSchedules())[0].lastFlowId, flow => { flow.status = 'completed'; });
    f.advance(360); await f.service.scheduler.tick(); assert.equal(f.started.length, 1);
});
test('Run now launches immediately, resets the interval and captures the acting administrator', async t => {
    const f = await fixture(t), job = await f.create(); f.advance(20);
    const result = await f.service.runScheduleNow(job.id, job.revision, 'manual-admin');
    assert.equal(f.started.length, 1); assert.equal(result.flow.createdBy, 'manual-admin');
    assert.equal(result.flow.scheduleId, job.id); assert.equal(result.flow.scheduledAt, '2026-10-09T07:20:00.000Z');
    assert.equal(result.schedule.nextRunAt, '2026-10-09T08:20:00.000Z'); assert.equal(result.schedule.revision, 2);
    assert.equal(result.schedule.createdBy, 'admin'); assert.equal(result.schedule.updatedBy, 'manual-admin');
    await f.service.store.update(result.flow.id, flow => { flow.status = 'completed'; });
    f.advance(40); await f.service.scheduler.tick(); assert.equal(f.started.length, 1);
    f.advance(20); await f.service.scheduler.tick(); assert.equal(f.started.length, 2);
});
test('Run now for daily and disabled jobs preserves their scheduling configuration', async t => {
    const f = await fixture(t);
    const daily = await f.create({ timing: { kind: 'daily', times: ['12:00', '18:00'], timeZone: 'Europe/Bucharest' } });
    f.advance(130);
    const result = await f.service.runScheduleNow(daily.id, daily.revision, 'admin');
    assert.equal(result.schedule.nextRunAt, '2026-10-09T15:00:00.000Z'); assert.deepEqual(result.schedule.timing, daily.timing);
    const disabled = await f.create({ enabled: false });
    const manual = await f.service.runScheduleNow(disabled.id, disabled.revision, 'admin');
    assert.equal(manual.schedule.enabled, false); assert.equal(manual.schedule.nextRunAt, null);
    assert.equal(manual.schedule.lastFlowId, manual.flow.id); assert.equal(f.started.length, 2);
});
test('Run now rejects stale, missing and held jobs without changing their next occurrence', async t => {
    const f = await fixture(t), job = await f.create();
    await assert.rejects(f.service.runScheduleNow(job.id, undefined, 'admin'), { statusCode: 400 });
    await assert.rejects(f.service.runScheduleNow(job.id, 0, 'admin'), { statusCode: 409 });
    await assert.rejects(f.service.runScheduleNow('cron_missing', 1, 'admin'), { statusCode: 404 });
    assert.equal(f.service.schedules.getSync(job.id).nextRunAt, job.nextRunAt);
    f.advance(20); const { flow, schedule } = await f.service.runScheduleNow(job.id, 1, 'admin');
    for (const state of ['pending', 'running']) {
        await f.service.store.update(flow.id, record => { record.status = state; });
        await assert.rejects(f.service.runScheduleNow(job.id, schedule.revision, 'admin'), { statusCode: 409 });
        assert.equal(f.service.schedules.getSync(job.id).nextRunAt, schedule.nextRunAt);
    }
    await f.service.scheduler.close();
    await assert.rejects(f.service.runScheduleNow(job.id, schedule.revision, 'admin'), { statusCode: 503 });
});
test('concurrent Run now requests and a due scheduler tick create only one execution', async t => {
    const f = await fixture(t), job = await f.create(); f.advance(60);
    const results = await Promise.allSettled([f.service.runScheduleNow(job.id, 1, 'admin'), f.service.runScheduleNow(job.id, 1, 'admin'), f.service.scheduler.tick()]);
    assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].reason.statusCode, 409);
    assert.equal(f.started.length, 1); assert.equal((await f.service.listSchedules())[0].nextRunAt, '2026-10-09T09:00:00.000Z');
    const second = await fixture(t), due = await second.create(); second.advance(60);
    const tick = second.service.scheduler.tick();
    await assert.rejects(second.service.runScheduleNow(due.id, due.revision, 'admin'), { statusCode: 409 });
    await tick; assert.equal(second.started.length, 1);
});
test('Run now records launch failure and keeps its reset slot without automatic retry', async t => {
    const f = await fixture(t), job = await f.create(); f.advance(20);
    f.service.runtimeManager.resolveCwd = async () => { throw new Error('Folder unavailable'); };
    await assert.rejects(f.service.runScheduleNow(job.id, 1, 'admin'), /Folder unavailable/);
    const failed = (await f.service.listSchedules())[0];
    assert.equal(failed.nextRunAt, '2026-10-09T08:20:00.000Z'); assert.equal(failed.lastOutcome, 'failed');
    assert.equal(failed.launching, false); assert.equal(failed.lastError, 'Folder unavailable');
    await f.service.scheduler.tick(); assert.equal(f.started.length, 0);
});
test('an in-flight manual claim blocks duplicates and is invalidated by edits, removal or shutdown', async t => {
    for (const operation of ['edit', 'disable', 'delete', 'shutdown']) {
        const f = await fixture(t), job = await f.create();
        let release, reached, blocked = false;
        const waiting = new Promise(resolve => { reached = resolve; });
        f.service.runtimeManager.resolveCwd = async () => {
            if (blocked) return f.root;
            blocked = true; reached(); return new Promise(resolve => { release = () => resolve(f.root); });
        };
        const launch = f.service.runScheduleNow(job.id, job.revision, 'admin');
        const rejected = assert.rejects(launch, /Cron job changed before launch/);
        await waiting;
        await assert.rejects(f.service.runScheduleNow(job.id, 2, 'admin'), { statusCode: 409 });
        let closing;
        if (operation === 'delete') await f.service.deleteSchedule(job.id);
        else if (operation === 'shutdown') closing = f.service.scheduler.close();
        else await f.service.saveSchedule({ revision: 2, ...(operation === 'disable' ? { enabled: false } : { name: 'Changed' }) }, 'admin', job.id);
        release(); await rejected; await closing;
        assert.equal(f.started.length, 0, operation); assert.equal((await f.service.store.list()).length, 0, operation);
    }
});

test('a Cron job is owned by its last signed saver; cron launches use it, run-now uses the actor without changing it', async t => {
    const f = await fixture(t);
    const created = await f.service.saveSchedule({ workflowTypeId: 'scheduled', folder: f.root, objective: 'Write the report',
        timing: { kind: 'interval', everyMinutes: 60 }, ownerPrincipal: 'user:mallory' }, 'alice', undefined, { ownerPrincipal: 'user:alice' });
    assert.equal(f.service.schedules.getSync(created.id).ownerPrincipal, 'user:alice', 'body owner fields are ignored');
    assert.equal(Object.hasOwn(created, 'ownerPrincipal'), false, 'schedule listings do not project the owner');
    const edited = await f.service.saveSchedule({ revision: created.revision, objective: 'Edited by B' }, 'bob', created.id, { ownerPrincipal: 'user:bob' });
    assert.equal(f.service.schedules.getSync(created.id).ownerPrincipal, 'user:bob');
    assert.equal(edited.createdBy, 'alice');
    assert.equal(edited.updatedBy, 'bob');
    f.advance(60); await f.service.scheduler.tick();
    assert.equal(f.started.at(-1).ownerPrincipal, 'user:bob');
    const scheduled = await f.service.store.get(f.service.schedules.getSync(created.id).lastFlowId);
    assert.equal(scheduled.ownerPrincipal, 'user:bob');
    await f.service.store.update(scheduled.id, flow => { flow.status = 'completed'; });
    const current = f.service.schedules.getSync(created.id);
    const manual = await f.service.runScheduleNow(created.id, current.revision, 'carol', { ownerPrincipal: 'user:carol' });
    assert.equal((await f.service.store.get(manual.flow.id)).ownerPrincipal, 'user:carol');
    assert.equal(f.started.at(-1).ownerPrincipal, 'user:carol');
    assert.equal(f.service.schedules.getSync(created.id).ownerPrincipal, 'user:bob', 'run-now never changes the schedule owner');
    // An unsigned saver makes the job a system job.
    const latest = f.service.schedules.getSync(created.id);
    await f.service.saveSchedule({ revision: latest.revision }, 'tool', created.id);
    assert.equal(f.service.schedules.getSync(created.id).ownerPrincipal, null);
});

test('a legacy Cron job without an owner launches as the system owner', async t => {
    const f = await fixture(t);
    const job = await f.create();
    const legacy = f.service.schedules.getSync(job.id);
    delete legacy.ownerPrincipal;
    f.service.schedules.saveSync(legacy);
    f.advance(60); await f.service.scheduler.tick();
    assert.equal(f.started.length, 1);
    assert.equal(f.started[0].ownerPrincipal, null);
    assert.equal((await f.service.store.get(f.service.schedules.getSync(job.id).lastFlowId)).ownerPrincipal, null);
});

test('agent schedules are generic, idempotent and isolated by signed caller', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t), actor = 'agent:example/producer';
    const input = { operation: 'upsert-schedule', key: 'daily-report', workflowTypeId: 'scheduled',
        objective: 'Write a report', privateContext: 'Private run context', timing: { kind: 'interval', everyMinutes: 1440 }, enabled: true };
    const [a,b] = await Promise.all([agentSchedule(f.service,actor,input),agentSchedule(f.service,actor,input)]);
    assert.equal(a.schedule.id,b.schedule.id);
    assert.equal(JSON.stringify(await f.service.listSchedules()).includes('Private run context'),false);
    assert.equal(JSON.stringify(a).includes('Private run context'),false);
    assert.equal(f.service.schedules.listSync().length,1);
    f.advance(60);
    assert.deepEqual(await agentSchedule(f.service,actor,input),a);
    assert.equal((await agentSchedule(f.service,'agent:other/producer',{operation:'get-schedule',key:input.key})).schedule,null);
    await assert.rejects(agentSchedule(f.service,'agent:other/producer',{operation:'delete-schedule',key:input.key}),/not found/);
    await agentSchedule(f.service,actor,{operation:'set-schedule-enabled',key:input.key,enabled:false});
    f.advance(1440); await f.service.scheduler.tick(); assert.equal(f.started.length,0);
    const resumed = await agentSchedule(f.service,actor,input);
    assert.equal(resumed.schedule.id,a.schedule.id);
    f.advance(1440); await f.service.scheduler.tick(); assert.equal(f.started.length,1);
    assert.equal(f.service.store.getSync(f.service.schedules.getSync(a.schedule.id).lastFlowId).objective,input.objective+'\n\n'+input.privateContext);
    const saved = f.service.schedules.getSync(a.schedule.id);
    const edited = await f.service.saveSchedule({ revision: saved.revision, objective: 'An edited request' }, 'admin', saved.id);
    assert.equal(f.service.schedules.getSync(edited.id).untrustedObjective, true);
    const other = await agentSchedule(f.service,'agent:other/producer',input);
    assert.notEqual(other.schedule.id,a.schedule.id);
    await agentSchedule(f.service,actor,{operation:'delete-schedule',key:input.key});
    assert.equal(f.service.schedules.listSync().length,1);
});

test('agent schedule reads expose execution progress without private context or mutations', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t), actor = 'agent:example/producer', key = 'progress';
    const created = await agentSchedule(f.service, actor, { operation: 'upsert-schedule', key,
        workflowTypeId: 'scheduled', objective: 'Review', privateContext: 'private-token',
        timing: { kind: 'interval', everyMinutes: 60 }, enabled: true });
    const read = () => agentSchedule(f.service, actor, { operation: 'get-schedule', key });
    assert.equal(created.schedule.executionStatus, null);
    f.advance(60); await f.service.scheduler.tick();
    assert.equal((await read()).schedule.executionStatus, 'running');
    f.advance(60); await f.service.scheduler.tick();
    const job = f.service.schedules.getSync(created.schedule.id);
    assert.equal(job.lastOutcome, 'skipped');
    assert.equal((await read()).schedule.executionStatus, 'running');
    await f.service.store.update(job.lastFlowId, flow => { flow.status = 'completed'; });
    assert.equal((await read()).schedule.executionStatus, 'completed');
    f.service.schedules.saveSync({ ...job, lastOutcome: 'failed', lastError: 'private-error' });
    assert.equal((await read()).schedule.executionStatus, 'failed');
    f.service.schedules.saveSync({ ...job, pendingLaunch: { token: 'private-claim' } });
    const before = f.service.schedules.getSync(job.id);
    const result = await read();
    assert.equal(result.schedule.executionStatus, 'launching');
    assert.deepEqual(f.service.schedules.getSync(job.id), before);
    assert.deepEqual(Object.keys(result.schedule).sort(), ['enabled', 'executionStatus', 'id', 'nextRunAt', 'revision']);
    assert.doesNotMatch(JSON.stringify(result), /private-|lastFlowId|objective/);
    assert.equal((await agentSchedule(f.service, 'agent:other/producer', { operation: 'get-schedule', key })).schedule, null);
});

test('disabling an agent schedule does not revalidate its workflow', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t), actor = 'agent:example/producer';
    const input = { operation: 'upsert-schedule', key: 'review', workflowTypeId: 'scheduled',
        objective: 'Review', timing: { kind: 'interval', everyMinutes: 1440 }, enabled: true };
    const created = await agentSchedule(f.service, actor, input);
    const getSync = f.service.registry.getSync;
    f.service.registry.getSync = () => null;
    try {
        const off = await agentSchedule(f.service, actor, { operation: 'set-schedule-enabled', key: input.key, enabled: false });
        assert.equal(off.schedule.id, created.schedule.id);
        assert.equal(off.schedule.enabled, false);
        assert.equal(off.schedule.nextRunAt, null);
    } finally { f.service.registry.getSync = getSync; }
    f.advance(1440); await f.service.scheduler.tick(); assert.equal(f.started.length, 0);
});

test('agent defaults fill existing schedules without disturbing launches or overriding administrator titles', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t);
    const call = input => agentSchedule(f.service, 'agent:example/producer', { key: 'review', ...input });
    const input = { operation: 'upsert-schedule', workflowTypeId: 'scheduled', objective: 'Review',
        timing: { kind: 'interval', everyMinutes: 720 }, enabled: true };
    const { schedule } = await call(input);
    const record = f.service.schedules.getSync(schedule.id);
    const pendingLaunch = { token: 'in-flight', scheduledAt: record.nextRunAt };
    f.service.schedules.saveSync({ ...record, pendingLaunch });
    const defaultTitle = 'x'.repeat(160);
    const { schedule: updated } = await call({ ...input, defaultTitle });
    assert.equal(updated.id, schedule.id);
    assert.equal(updated.nextRunAt, schedule.nextRunAt);
    assert.deepEqual(f.service.schedules.getSync(schedule.id).pendingLaunch, pendingLaunch);
    assert.equal((await f.service.listSchedules())[0].title, defaultTitle);
    assert.deepEqual((await call({ ...input, defaultTitle })).schedule, updated);
    await assert.rejects(call({ ...input, defaultTitle: 'x'.repeat(161) }), /defaultTitle/);
    const saved = await f.service.saveSchedule({ revision: updated.revision, title: 'Editorial review' }, 'admin', schedule.id);
    const { schedule: changed } = await call({ ...input, defaultTitle: 'New research title' });
    assert.equal((await f.service.listSchedules())[0].title, 'Editorial review');
    assert.equal(changed.nextRunAt, saved.nextRunAt);
    const cleared = await f.service.saveSchedule({ revision: changed.revision, title: '' }, 'admin', schedule.id);
    assert.equal(cleared.title, 'New research title');
    const { schedule: created } = await call({ ...input, key: 'second', defaultTitle });
    assert.equal((await f.service.listSchedules()).find(job => job.id === created.id).title, defaultTitle);
});

test('an unchanged agent upsert confirms the trust of an older schedule once without disturbing its launch', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t);
    const input = { operation: 'upsert-schedule', key: 'review', workflowTypeId: 'scheduled', objective: 'Review',
        privateContext: 'Context', timing: { kind: 'interval', everyMinutes: 720 }, enabled: true };
    const upsert = change => agentSchedule(f.service, 'agent:example/producer', { ...input, ...change });
    const { schedule } = await upsert();
    const store = f.service.schedules, read = () => store.getSync(schedule.id);
    // A missing flag predates it. An explicit one can come from switching such a record, or from an administrator's text that the agent now sends.
    for (const untrustedObjective of [undefined, true]) {
        const before = store.saveSync({ ...read(), untrustedObjective, lastFlowId: 'flow_earlier', pendingLaunch: { token: 'in-flight' } });
        f.advance(5);
        await agentSchedule(f.service, 'agent:other/producer', { operation: 'get-schedule', key: input.key });
        await agentSchedule(f.service, 'agent:example/producer', { operation: 'get-schedule', key: input.key });
        assert.equal(read().untrustedObjective, untrustedObjective);
        await upsert();
        const confirmed = read();
        assert.equal(confirmed.untrustedObjective, false);
        for (const field of ['nextRunAt', 'lastFlowId', 'pendingLaunch', 'objective', 'privateContext', 'enabled']) assert.deepEqual(confirmed[field], before[field], field);
        assert.equal(confirmed.revision, before.revision + 1);
        f.advance(5);
        await upsert();
        assert.deepEqual(read(), confirmed);
    }
    // The label and the trust are saved together.
    store.saveSync({ ...read(), untrustedObjective: undefined });
    const { revision } = read();
    await upsert({ defaultTitle: 'Weekly review' });
    assert.equal(read().untrustedObjective, false);
    assert.equal(read().defaultTitle, 'Weekly review');
    assert.equal(read().revision, revision + 1);
});

test('switching a schedule keeps an unknown trust unknown and never confirms edited text', async t => {
    const { agentSchedule } = await import('../server/roboflow/agent-schedules.mjs');
    const f = await fixture(t);
    const input = { operation: 'upsert-schedule', key: 'review', workflowTypeId: 'scheduled', objective: 'Review',
        timing: { kind: 'interval', everyMinutes: 60 }, enabled: true };
    const call = change => agentSchedule(f.service, 'agent:example/producer', { ...input, ...change });
    const { schedule } = await call();
    const store = f.service.schedules, read = () => store.getSync(schedule.id);
    store.saveSync({ ...read(), untrustedObjective: undefined });
    for (const enabled of [false, true]) {
        await call({ operation: 'set-schedule-enabled', enabled });
        assert.equal(Object.hasOwn(read(), 'untrustedObjective'), false);
        await f.service.saveSchedule({ revision: read().revision, enabled: !enabled }, 'admin', schedule.id);
        assert.equal(Object.hasOwn(read(), 'untrustedObjective'), false);
        await f.service.saveSchedule({ revision: read().revision, enabled }, 'admin', schedule.id);
    }
    assert.ok(read().nextRunAt);
    // Unknown still means untrusted at launch.
    let launched;
    const startFlow = f.service.scheduler.startFlow;
    f.service.scheduler.startFlow = (flow, options) => { launched = flow.untrustedObjective; return startFlow(flow, options); };
    f.advance(60); await f.service.scheduler.tick();
    assert.equal(launched, true);
    // An administrator's text stays untrusted, also when the agent only switches the schedule.
    await f.service.saveSchedule({ revision: read().revision, objective: 'Edited' }, 'admin', schedule.id);
    assert.equal(read().untrustedObjective, true);
    for (const enabled of [false, true]) await call({ operation: 'set-schedule-enabled', enabled });
    assert.equal(read().untrustedObjective, true);
    assert.equal(read().objective, 'Edited');
    // The agent replaces that text with its own.
    await call();
    assert.equal(read().objective, 'Review');
    assert.equal(read().untrustedObjective, false);
    for (const enabled of [false, true]) await call({ operation: 'set-schedule-enabled', enabled });
    assert.equal(read().untrustedObjective, false);
});
