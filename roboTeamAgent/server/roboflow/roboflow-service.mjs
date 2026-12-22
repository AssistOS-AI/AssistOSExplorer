import { describeScanPolicy } from './scan-contract.mjs';
import { WorkflowInputGuard, inputGuardAnalysisId } from './inputGuard.mjs';
import { objectiveReviewExcerpts, objectiveReviewRanges } from './inputGuard-context.mjs';
import { inputGuardNodeId } from './inputGuard-state.mjs';
import { Subflows, CONTINUE_PROMPT } from './subflows.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { RoboFlowDatabase } from './database.mjs';
import { WorkflowRegistry } from './workflow-registry.mjs';
import { FLOWS_FOLDER } from './workflow-files.mjs';
import { TaskFlowStore } from './task-flow-store.mjs';
import { ScheduleStore } from './schedule-store.mjs';
import { ScheduleFolders } from './schedule-folders.mjs';
import { RunFolders, jobFolderName } from './run-folders.mjs';
import { WorkflowScheduler } from './workflow-scheduler.mjs';
import { normalizeWorkflow, invalid, textField, graphDiagnostics, isCoordinator, resolveWorkflowObjective, assertRunnable } from './graph.mjs';
import { coverage, matchRobot, canRunWorkflow, robotSelections, discoverWorkflowSkillsets } from './skill-matching.mjs';
import { parseRoute, parseWorkflowResponse, workflowResponseContext } from './result-parser.mjs';
import { generationPrompt, routingPrompt, buildWorkflowTaskPrompt, creatorPrompt } from '../../copilot/src/lib/prompts.mjs';
import { presetGraph, readPresets } from './workflow-presets.mjs';
import { requiredDocumentationRepository } from '../required-skills.mjs';
import { EXECUTION_TASK_TYPES, EXECUTION_TYPES } from './constants.mjs';
import { robotCodingAgents, GUI_CODING_AGENTS } from '../coding-agents.mjs';
import { recordWorkflowAlaFailure } from '../robot-ala-failures.mjs';
import { phaseRobots, retryUnavailablePhase } from './workflow-failover.mjs';
import { retryWorkflowResponse } from './response-retry.mjs';

function hasObjectiveBinding(review, flow) {
    if (!review.reviewId || !review.resultDigest || review.objectiveDigest !== flow.quarantine?.sha256) return false;
    const analysisId = inputGuardAnalysisId();
    if (analysisId === undefined) return review.version === 1 && flow.quarantine?.contractVersion !== 2;
    if (review.version !== 2 || !review.contextDigest || review.analysisId !== analysisId) return false;
    try {
        return review.policyId === describeScanPolicy({ revision: 'technical-editorial-v1', analysisId }).policyId;
    } catch { return false; }
}

const terminal = state => ['completed', 'failed', 'paused', 'terminated'].includes(state);
// Live Sessions owner: the signed principal (user:<id>) of the user who started
// the work. Anything else, including internal callers, is the system owner.
export const ownerPrincipalOf = value => typeof value === 'string' && /^user:.+/u.test(value) ? value : null;
const OBSERVED_TASK_EVENTS = new Set(['progress', 'state', 'terminal', 'agent']);
const missing = () => Object.assign(new Error('workflow run not found'), { statusCode: 404 });

// A run has one status. Running wins over everything, then pause, then failure:
// there is no partially paused run while any phase is still active.
function deriveFlowStatus(instances) {
    const states = instances.map(instance => instance.state);
    if (states.some(state => ['queued', 'starting', 'running', 'pausing'].includes(state))) return 'running';
    if (states.some(state => state === 'paused')) return 'paused';
    if (states.some(state => state === 'failed')) return 'failed';
    return 'completed';
}

export class RoboFlowService {
    constructor(options = {}) {
        this.robotStore = options.robotStore;
        this.runtimeManager = options.runtimeManager;
        this.skillsets = options.skillsets || this.runtimeManager?.skillsets;
        this.database = options.database || new RoboFlowDatabase(options.databaseFile);
        this.workspaceRoot = options.workspaceRoot || this.runtimeManager?.workspaceRoot || path.dirname(this.database.file);
        this.scheduleFolders = new ScheduleFolders(this.workspaceRoot);
        // Saved workflow types are JSON files in a flows folder next to the database (/root/roboflow/flows), like workspace
        // workflow files; built-in ones ship with the agent.
        this.presets = options.presets || readPresets();
        this.registry = new WorkflowRegistry({ directory: options.workflowsDirectory || path.join(path.dirname(this.database.file), FLOWS_FOLDER),
            presetIds: this.presets.map(preset => preset.id), workspaceRoot: this.workspaceRoot, folders: this.scheduleFolders });
        this.inputGuard = new WorkflowInputGuard(this.database, options.inputGuardCall);
        this.inputGuardPolls = new Map();
        this.inputGuardPollMs = options.inputGuardPollMs ?? 1000;
        this.store = new TaskFlowStore({ database: this.database });
        this.runFolders = new RunFolders({ folders: this.scheduleFolders,
            resolveCwd: folder => this.runtimeManager.resolveCwd(folder), now: options.scheduleNow });
        this.schedules = new ScheduleStore({ database: this.database, registry: this.registry,
            resolveCwd: folder => this.runFolders.base(folder),
            defaultFolder: () => this.scheduleFolders.defaultFolder(), now: options.scheduleNow });
        this.scheduler = new WorkflowScheduler({ schedules: this.schedules, flows: this.store,
            startFlow: (input, options) => this.startFlow(input, options), resumeFlow: id => this.resumeFlow(id), now: options.scheduleNow, pollMs: options.schedulePollMs });
        this.random = options.random || Math.random;
        this.maxVisits = Number(options.maxVisits ?? process.env.ROBOTEAM_WORKFLOW_MAX_VISITS ?? 500);
        this.presetRetryMs = Number(options.presetRetryMs ?? 5000);
        this.closed = false;
        this.presetTimer = null;
        if (!Number.isSafeInteger(this.maxVisits) || this.maxVisits < 1) throw new Error('Workflow visit limit must be a positive integer');
        this.discover = options.discoverSkillsets || (() => discoverWorkflowSkillsets(this.skillsets?.repositoriesClient));
        this.bindings = new Map();
        if (this.runtimeManager) {
            this.runtimeManager.requestHumanInput = (taskId, input) => this.requestHumanInput(taskId, input);
            this.runtimeManager.assertHumanInputAnswered = async (taskId, workflowRunId) => {
                for (const flow of await this.store.list()) {
                    if (flow.status === 'terminated' && (flow.id === workflowRunId || flow.instances.some(item => item.runtimeTaskId === taskId))) {
                        throw invalid('Terminated workflows cannot be continued');
                    }
                }
                if ((await this.store.list()).some(flow => flow.humanInput?.status === 'pending' && flow.humanInput.runtimeTaskId === taskId)) {
                    throw invalid('Answer the pending human-input question before continuing');
                }
            };
        }
        this.chains = new Map();
        this.subflows = new Subflows(this);
        this.generations = new Map();
        this.generationTasks = new Map();
    }
    async initialize() {
        this.closed = false;
        await this.registry.initialize();
        await this.store.initialize();
        for (const preset of this.presets) if (!preset.repositories.length) this.registry.addPreset(presetGraph(preset));
        // Presets that name a repository need the Ploinky marketplace, which may not route to
        // this agent until it is ready (for example during a reinstall). They are loaded in the
        // background so startup never waits for or fails on them.
        this.presetReady = this._loadPresets();
        for (const flow of await this.store.list()) {
            if (['pending', 'completed', 'failed', 'terminated'].includes(flow.status)) continue;
            const recovered = new Map();
            for (const instance of flow.instances) {
                const task = this.runtimeManager?.recoveredTask?.(instance.runtimeTaskId);
                if (!task || task.robotId !== instance.robotId || task.request.workflowRunId !== flow.id
                    || task.request.workflowInstanceId !== instance.id) continue;
                recovered.set(instance.id, task);
                this.bindings.set(task.taskId, { flowId: flow.id, instanceId: instance.id, manual: true });
            }
            await this.store.update(flow.id, current => {
                for (const instance of current.instances) {
                    if (['completed', 'failed', 'terminated'].includes(instance.state)) continue;
                    const task = recovered.get(instance.id);
                    if (task && ['starting', 'running', 'stopping', 'exited'].includes(task.remoteState) && !current.pauseRequested
                        && (instance.state !== 'paused' || instance.systemRecovery)) {
                        if (current.humanInput?.status !== 'pending' || current.humanInput.runtimeTaskId !== task.taskId) instance.state = 'running';
                        instance.error = null;
                        delete instance.systemRecovery;
                    } else if (!terminal(instance.state)) {
                        instance.state = 'paused'; instance.error = 'interrupted by service restart'; instance.endedAt = new Date().toISOString();
                        if (!current.pauseRequested && current.humanInput?.status !== 'pending') instance.systemRecovery = true;
                    }
                    if (instance.state === 'paused' && instance.error === 'interrupted by service restart'
                        && !current.pauseRequested && current.humanInput?.status !== 'pending') instance.systemRecovery = true;
                }
                this._derive(current);
            });
        }
        for (const flow of await this.store.list()) if (flow.humanInput?.status === 'pending') await this.store.update(flow.id, current => {
            const task = this.runtimeManager?.recoveredTask?.(current.humanInput.runtimeTaskId);
            current.humanInput.executionEnded = !task || !['starting', 'running', 'stopping'].includes(task.remoteState);
            current.status = 'paused';
            const instance = current.instances.find(item => item.id === current.humanInput.instanceId);
            if (instance) { instance.state = 'paused'; instance.endedAt ||= new Date().toISOString(); }
        });
        for (const flow of await this.store.list()) if (flow.status === 'terminated') await this.terminateFlow(flow.id);
        this.store.onStatusChange = flow => {
            if (!flow.parentFlowId) return;
            void this._serialize(flow.parentFlowId, () => this.subflows.reconcile(flow.parentFlowId))
                .catch(error => this._serialize(flow.parentFlowId, () => this._fail(flow.parentFlowId, error.message)).catch(() => {}));
        };
        // Saved run snapshots recover older executions; reads never mark an error as seen.
        for (const flow of (await this.store.list()).reverse()) this.robotStore.executionHistory?.syncFlow(flow, { recover: true });
        this.store.subscribe(event => {
            if (event.kind === 'flow') {
                const flow = this.store.getSync(event.flowId);
                if (flow) this.robotStore.executionHistory?.syncFlow(flow);
            }
        });
        this.scheduler.initialize();
    }

    startRecovery() {
        if (this.closed || this.recoveryTimer) return;
        const tick = () => { void this.recoverInterruptedFlows().catch(error => console.error('[roboflow] recovery:', error.message)); };
        this.recoveryTimer = setInterval(tick, 1000);
        this.recoveryTimer.unref?.();
        tick();
    }

    async recoverInterruptedFlows() {
        if (this.closed) return;
        if (this.recoveryPending) return this.recoveryPending;
        this.recoveryPending = this._recoverInterruptedFlows();
        try { await this.recoveryPending; } finally { this.recoveryPending = null; }
    }

    async _recoverInterruptedFlows() {
        for (const snapshot of await this.store.list()) {
            if (this.closed) return;
            if (!snapshot.instances.some(phase => phase.state === 'paused' && (phase.systemRecovery || phase.creatorInstanceId))) continue;
            await this._serialize(snapshot.id, async () => {
                const flow = await this.store.get(snapshot.id);
                if (this.closed || flow.pauseRequested || flow.status === 'terminated' || flow.humanInput?.status === 'pending') return;
                if (flow.parentFlowId) {
                    const parent = await this.store.get(flow.parentFlowId);
                    if (!parent || parent.pauseRequested || parent.status === 'terminated' || parent.humanInput?.status === 'pending') return;
                }
                for (const instance of flow.instances.filter(item => item.systemRecovery && item.state === 'paused')) {
                    if (isCoordinator(flow.graph.tasks.find(node => node.id === instance.taskId))) continue;
                    // Replayed terminal output must finish before continuing the same native conversation.
                    const task = instance.runtimeTaskId && this.runtimeManager.taskStatus?.(instance.robotId, instance.runtimeTaskId);
                    if (task && ['queued', 'starting', 'running'].includes(task.state)) continue;
                    try {
                        await this._resumeInstance(flow.id, instance.id, CONTINUE_PROMPT);
                    } catch (error) {
                        await this.store.update(flow.id, current => {
                            const phase = current.instances.find(item => item.id === instance.id);
                            phase.error = `Waiting to resume after service interruption: ${error.message}`;
                        });
                    }
                }
                // Coordinators derive their state from children; they never launch another robot attempt.
                if (!this.closed && flow.instances.some(item => item.creatorInstanceId)) await this.subflows.reconcile(flow.id);
            });
        }
    }
    async _repositoryRoots(preset) {
        const roots = {};
        for (const name of preset.repositories) {
            if (name !== 'DocumentationSkills') throw new Error(`repository ${name} is not supported in built-in workflows`);
            roots[name] = await requiredDocumentationRepository(this.skillsets);
        }
        return roots;
    }
    async _loadPresets() {
        const reported = new Set();
        while (!this.closed) {
            const pending = this.presets.filter(preset => !this.registry.presets.has(preset.id));
            if (!pending.length) return true;
            for (const preset of pending) {
                try {
                    this.registry.addPreset(presetGraph(preset, await this._repositoryRoots(preset)));
                    if (reported.has(preset.id)) console.log(`[roboflow] ${preset.name} workflow is available.`);
                } catch (error) {
                    if (this.closed) return false;
                    if (!reported.has(preset.id)) console.error(`[roboflow] ${preset.name} workflow is not available yet (${error.message}); retrying every ${this.presetRetryMs} ms.`);
                    reported.add(preset.id);
                }
            }
            if (this.presets.every(preset => this.registry.presets.has(preset.id))) return true;
            await new Promise((resolve) => {
                this.presetWake = resolve;
                this.presetTimer = setTimeout(resolve, this.presetRetryMs);
            });
            this.presetTimer = null; this.presetWake = null;
        }
        return false;
    }
    _derive(flow) {
        if (flow.status === 'terminated') return;
        flow.status = flow.humanInput?.status === 'pending' ? 'paused' : deriveFlowStatus(flow.instances);
        flow.finishedAt = flow.status === 'running' ? null : new Date().toISOString();
        if (flow.status !== 'failed') flow.error = null;
    }
    _serialize(id, operation) {
        const previous = this.chains.get(id) || Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        this.chains.set(id, next);
        void next.finally(() => { if (this.chains.get(id) === next) this.chains.delete(id); }).catch(() => {});
        return next;
    }
    async catalog() { return this.discover(); }
    async validateDraft(input) {
        const graph = normalizeWorkflow({ ...input, name: input.name || 'Draft' });
        return { graph, coverage: coverage(graph, await this.robotStore.list()), diagnostics: graphDiagnostics(graph) };
    }
    async listWorkflows() {
        const robots = await this.robotStore.list();
        return (await this.registry.list()).map(graph => ({ ...graph, inputGuardEnabled: this.inputGuard.enabled(graph.id),
            coverage: coverage(graph, robots), compatibleRobotIds: robots.filter(robot => canRunWorkflow(robot, graph)).map(robot => robot.id),
            diagnostics: graphDiagnostics(graph) }));
    }
    async refreshCoverage() { return this.listWorkflows(); }
    // Workflow files that were found but are not workflows: invalid, or with an id already in use.
    workflowFileErrors() { return this.registry.fileErrors; }
    async createWorkflow({ location, ...input }) { const graph = await this.registry.create(input, { location: location || undefined }); return { ...graph, inputGuardEnabled: this.inputGuard.enabled(graph.id), coverage: coverage(graph, await this.robotStore.list()) }; }
    async updateWorkflow(id, input) {
        const graph = await this.registry.update(id, input);
        if (!graph) throw Object.assign(invalid('workflow not found'), { statusCode: 404 });
        return { ...graph, inputGuardEnabled: this.inputGuard.enabled(graph.id), coverage: coverage(graph, await this.robotStore.list()) };
    }
    async deleteWorkflow(id) {
        const removed = await this.registry.remove(id, { beforeRemove: id => this.schedules.assertWorkflowRemovable(id) });
        if (removed) this.inputGuard.configure(id, { enabled: true });
        return removed;
    }
    async listSchedules() {
        const root = await this.scheduleFolders.root();
        return this.schedules.listSync().map(job => {
            const { pendingLaunch, ...record } = job;
            delete record.name;
            delete record.ownerPrincipal;
            delete record.privateContext;
            delete record.untrustedObjective;
            if (this.runFolders.isLegacyDefault(record.folder, root)) record.folder = path.join(root, 'workflow-runs');
            const workflow = this.registry.getSync(job.workflowTypeId);
            const workflowName = workflow?.name || job.workflowTypeId;
            const flow = job.lastFlowId && this.store.getSync(job.lastFlowId);
            return { ...record, folderLabel: this.scheduleFolders.label(record.folder, root), jobFolder: jobFolderName(job.workflowTypeId, job.id), workflowName,
                title: job.title || job.defaultTitle || workflowName, lastRunAt: flow?.createdAt || null,
                effectiveObjective: job.objective || workflow?.defaultObjective || '',
                lastFlowStatus: flow?.status || null, lastFlowError: flow?.error || null, launching: Boolean(pendingLaunch) };
        });
    }
    async saveSchedule(input, createdBy, id, { ownerPrincipal = null } = {}) {
        const saved = await this.schedules.save(input, createdBy, id, { ownerPrincipal: ownerPrincipalOf(ownerPrincipal) });
        return (await this.listSchedules()).find(job => job.id === saved.id);
    }
    async deleteSchedule(id) { return this.schedules.remove(id); }
    async runScheduleNow(id, revision, createdBy, { ownerPrincipal = null } = {}) {
        const flow = await this.scheduler.runNow(id, revision, createdBy, { ownerPrincipal: ownerPrincipalOf(ownerPrincipal) });
        return { flow, schedule: (await this.listSchedules()).find(job => job.id === id) || null };
    }
    // A workflow a robot started may use only that robot. Every task is checked before anything starts.
    async assertRestrictedRobot(graph, executionType, restrictToRobot) {
        if (!restrictToRobot) return;
        const robot = (await this.robotStore.list()).find(item => item.id === restrictToRobot);
        if (!canRunWorkflow(robot, graph, executionType)) {
            throw invalid('A workflow started by a robot can only use that robot. Start it from the RoboTeam screen to use other robots.');
        }
    }
    async startFlow(input, { onCreated, scheduleId, scheduledAt } = {}) {
        const graph = await this.registry.get(input.workflowTypeId);
        if (!graph) throw Object.assign(invalid('workflow not found'), { statusCode: 404 });
        assertRunnable(graph);
        if (graph.kind === 'default' ? !EXECUTION_TYPES.includes(input.executionType) : input.executionType !== undefined) throw invalid('executionType is required only for the default workflow');
        const objective = textField(input.objective, 'objective', 32768);
        resolveWorkflowObjective(graph, objective);
        const restrictToRobot = typeof input.restrictToRobot === 'string' && input.restrictToRobot ? input.restrictToRobot : null;
        await this.assertRestrictedRobot(graph, input.executionType, restrictToRobot);
        const allocated = Boolean(scheduleId) || !input.folder;
        const folder = scheduleId ? await this.runFolders.forJob(input.folder, graph.id, scheduleId)
            : allocated ? await this.runFolders.create(input.folder) : await this.runtimeManager.resolveCwd(input.folder);
        let flow, quarantine;
        const withUserInput = input.untrustedObjective === true && Boolean(objective);
        try {
            if (withUserInput) quarantine = await this.inputGuard.quarantine(objective);
            flow = await this.store.createFromWorkflow(this.registry, graph.id, { folder, objective: quarantine ? 'Process the submitted workflow request.' : objective, createdBy: input.createdBy || '',
                ownerPrincipal: ownerPrincipalOf(input.ownerPrincipal), ...(restrictToRobot ? { restrictToRobot } : {}),
                ...(scheduleId ? { scheduleId, scheduledAt } : {}),
                ...(graph.kind === 'default' ? { executionType: input.executionType } : {}) }, onCreated, (freshGraph, run) => this.inputGuard.prepareRun(freshGraph, run, quarantine));
        } catch (error) {
            await this.inputGuard.discard(quarantine);
            if (allocated) await this.runFolders.discard(folder);
            throw error;
        }
        await this._serialize(flow.id, async () => { await this._prepareVisit(flow.id, flow.graph.entryTaskId); });
        const dispatch = this._serialize(flow.id, () => this._dispatch(flow.id));
        if (flow.graph.entryTaskId === inputGuardNodeId) void dispatch.catch(() => {});
        else await dispatch;
        return this.getFlow(flow.id, { logMode: 'none' });
    }
    _instance(taskId, sequence) {
        return { id: TaskFlowStore.newInvocationId(), sequence, taskId, state: 'queued', robotName: null, robotId: null,
            runtimeTaskId: null, nextEdgeId: null, createdAt: new Date().toISOString(), startedAt: null, endedAt: null, error: null };
    }
    async _prepareVisit(id, taskId) {
        await this.store.update(id, flow => {
            const instance = this._instance(taskId, flow.instances.length);
            flow.instances.push(instance); flow.currentInstanceId = instance.id;
        });
    }
    async _dispatch(id, instanceId = null, continuationPrompt = '', { retryScan = false } = {}) {
        let flow = await this.store.get(id);
        if (!flow || terminal(flow.status)) return;
        const instance = flow.instances.find(item => item.id === (instanceId || flow.currentInstanceId));
        if (!instance || instance.state !== 'queued' || instance.runtimeTaskId || flow.pauseRequested) return;
        const node = flow.graph.tasks.find(task => task.id === instance.taskId);
        try {
            if (flow.instances.length > this.maxVisits) throw new Error('maximum task visits reached');
            if (node?.kind === 'inputGuard') return await this._inspectInput(flow, instance, { retryScan });
            if ((flow.quarantine || flow.graph.inputGuardInput || flow.inputGuardInput)
                && !flow.instances.some(phase => phase.taskId === inputGuardNodeId && phase.state === 'completed')) {
                throw Error('Input Guard verification is required before starting the robot.');
            }
            if (isCoordinator(node)) return await this.subflows.dispatch(flow, instance);
            const mode = flow.graph.kind === 'default' ? flow.executionType : node.executionType;
            const robots = phaseRobots(await this.robotStore.list(), flow, node, instance);
            if (!robots.length) throw new Error(`No robot has matching skillsets for task ${node.id}`);
            const eligible = robots.filter(robot => mode === 'terminal' || GUI_CODING_AGENTS.some(agent => robotCodingAgents(robot).includes(agent)));
            if (!eligible.length) throw new Error(`No matching robot supports ${mode} for task ${node.id}`);
            const idle = mode === 'terminal' ? eligible : eligible.filter(robot => !this.runtimeManager.guiBusy?.(robot.id));
            const pool = idle.length ? idle : eligible;
            const robot = pool[Math.min(pool.length - 1, Math.floor(this.random() * pool.length))];
            const previous = [];
            for (const visit of flow.instances) if (visit.state === 'completed' && visit.taskId !== inputGuardNodeId) previous.push({ taskId: visit.taskId, instanceId: visit.id,
                ...(visit.creatorInstanceId && visit.childFlowIds
                    ? { response: JSON.stringify(await this.subflows.results(visit.childFlowIds)) }
                    : workflowResponseContext(await this.store.readOutput(id, visit.id, 'result'), flow.graph, visit.taskId)) });
            let previousSubflowFinalResponse;
            if (flow.previousChildFlowId) {
                const preceding = await this.store.get(flow.previousChildFlowId);
                if (preceding?.status !== 'completed') {
                    if (!flow.previousChildFailureAllowed || !['failed','terminated'].includes(preceding?.status)) throw invalid('The preceding sub-workflow must complete first');
                    previousSubflowFinalResponse = JSON.stringify({flowId:preceding.id,status:preceding.status,error:preceding.error});
                } else {
                    const last = preceding.instances.at(-1);
                    if (!last) throw invalid('The preceding sub-workflow has no final task');
                    previousSubflowFinalResponse = workflowResponseContext(
                        await this.store.readOutput(preceding.id, last.id, 'result'), preceding.graph, last.taskId).response;
                }
            }
            const task = buildWorkflowTaskPrompt({ objective: flow.quarantine ? await this.inputGuard.objective(flow.quarantine) : flow.objective, currentTaskId: node.id, graph: flow.graph,
                previousFinalResponses: previous, continuationPrompt, previousSubflowFinalResponse });
            if (Buffer.byteLength(task, 'utf8') > 1024 * 1024) throw new Error('Workflow final-response context exceeds the 1 MiB input limit');
            const outgoing = flow.graph.edges.filter(edge => edge.sourceTaskId === node.id);
            const runtimeTaskId = crypto.randomUUID();
            await this.store.update(id, current => {
                const visit = current.instances.find(item => item.id === instance.id);
                Object.assign(visit, { robotId: robot.id, robotName: robot.name, executionType: mode, runtimeTaskId,
                    logRef: `.roboteam/roboflow/${id}/${instance.id}.log`, resultRef: `.roboteam/roboflow/${id}/${instance.id}.result` });
            });
            this.bindings.set(runtimeTaskId, { flowId: id, instanceId: instance.id });
            const selections = robotSelections(robot);
            const required = node.skillsets.map(identity => selections.find(set => set.id === identity));
            const skillSets = required.filter(item => item.kind === 'skillset').map(item => item.selector);
            const skills = required.filter(item => item.kind === 'skill').map(item => item.selector);
            const started = await this._startTask(robot, { cwd: flow.folder, task, taskType: EXECUTION_TASK_TYPES[mode], runtimeTaskId, workflowRunId: id,
                workflowInstanceId: instance.id, ownerPrincipal: ownerPrincipalOf(flow.ownerPrincipal), skillSets, skills,
                ...(node.effort ? { effort: node.effort } : {}),
                requiredWorkflowSkillsets: node.skillsets, workflowCreator: node.creator === true, allowsHumanInput: node.allowsHumanInput === true,
                ...(mode === 'terminal' && node.environment ? { environment: node.environment } : {}),
                systemPrompt: [node.creator ? creatorPrompt(flow.graph, node.id, await this.subflows.catalog()) : outgoing.length > 1 ? routingPrompt(flow.graph, node.id) : '',
                    node.allowsHumanInput ? 'For a blocking business decision not answered by the prompt or context, use the required require-human-input skill. After its script succeeds, end this execution immediately without a route or creator plan; RoboFlow will wait for the user answer.' : ''].filter(Boolean).join('\n\n') });
            if (started?.sessionUrl) await this.store.update(id, current => {
                const visit = current.instances.find(item => item.id === instance.id);
                if (visit) visit.sessionUrl = started.sessionUrl;
            });
            return { ...started, robotId: robot.id, robotName: robot.name };
        } catch (error) { await this._fail(id, error.message); }
    }
    async _inspectInput(flow, instance, { retryScan = false } = {}) {
        if (instance.state === 'queued') await this.store.update(flow.id, current => {
            const visit = current.instances.find(item => item.id === instance.id);
            visit.startedAt ||= new Date().toISOString();
            visit.state = 'running';
        });
        let result;
        try {
            if (flow.quarantine && flow.inputGuardEnabled && flow.quarantine.contractVersion !== 2
                && (inputGuardAnalysisId() !== undefined || flow.inputGuardReview?.version === 2)) {
                await this.store.update(flow.id, current => {
                    current.quarantine.scanReferences ??= [{ id: current.quarantine.id }];
                    current.quarantine.contractVersion = 2;
                });
                flow.quarantine.scanReferences ??= [{ id: flow.quarantine.id }];
                flow.quarantine.contractVersion = 2;
            }
            if (flow.inputGuardReview?.status === 'approved' && flow.inputGuardReview.instanceId === instance.id) {
                if (!hasObjectiveBinding(flow.inputGuardReview, flow)) {
                    await this.store.update(flow.id, current => { current.inputGuardReview.status = 'recheck'; });
                    flow.inputGuardReview.status = 'recheck';
                } else {
                    if (!await this.inputGuard.reviewMatches(flow.quarantine, flow.inputGuardReview)) throw Error('Stale review');
                }
            }
            result = await this.inputGuard.inspect(flow, {
                objectiveApproved: flow.inputGuardReview?.status === 'approved' && flow.inputGuardReview.instanceId === instance.id,
                retryScan,
                rememberScan: async reference => {
                    const refs = flow.quarantine.scanReferences || [];
                    for (const old of refs) {
                        if (JSON.stringify(old) === JSON.stringify(reference)) continue;
                        if (!await this.inputGuard.discardObjectiveScan(old.id, old.identity)) throw Error('Previous scan cleanup pending');
                        await this.store.update(flow.id, current => {
                            current.quarantine.scanReferences = (current.quarantine.scanReferences || []).filter(item => JSON.stringify(item) !== JSON.stringify(old));
                        });
                        flow.quarantine.scanReferences = flow.quarantine.scanReferences.filter(item => JSON.stringify(item) !== JSON.stringify(old));
                    }
                    await this.store.update(flow.id, current => {
                        if (current.quarantine.contractVersion === 2 && !current.quarantine.scanReferences) {
                            // A later poll can replace the active identity but cannot account for pre-upgrade jobs.
                            current.quarantine.legacyWithdrawal = { id: current.quarantine.id, contractVersion: 2,
                                objectiveSha256: current.quarantine.sha256 ?? null };
                        }
                        current.quarantine.scanReferences ||= [];
                        if (!current.quarantine.scanReferences.some(item => JSON.stringify(item) === JSON.stringify(reference))) current.quarantine.scanReferences.push(reference);
                    });
                },
                forgetScan: async reference => this.store.update(flow.id, current => {
                    current.quarantine.scanReferences = (current.quarantine.scanReferences || []).filter(item => JSON.stringify(item) !== JSON.stringify(reference));
                }),
            });
        }
        catch { result = { state: 'unavailable' }; }
        if (result.state === 'pending') {
            this._pollInputGuard(flow.id, instance.id);
            return;
        }
        if (result.state === 'passed') {
            const edge = flow.graph.edges.find(edge => edge.sourceTaskId === inputGuardNodeId);
            return this._advance(flow.id, instance.id, edge, null, result);
        }
        if (result.state === 'review') {
            await this.store.update(flow.id, current => {
                current.inputGuardReview = { status: 'pending', instanceId: instance.id,
                    reviewId: crypto.randomUUID(), version: result.version || 1, objectiveDigest: flow.quarantine.sha256,
                    ...(result.version === 2 ? { contextDigest: result.contextDigest, policyId: result.policyId, analysisId: result.analysisId } : {}),
                    resultDigest: result.resultDigest || crypto.createHash('sha256').update(JSON.stringify({ version: 1, findings: result.findings })).digest('hex'),
                    reasons: [...new Set((result.findings || []).map(finding => finding?.reason)
                        .filter(reason => typeof reason === 'string' && /^[a-z_-]+$/.test(reason)))] };
                current.inputGuardReviewRanges = objectiveReviewRanges(result.findings || []);
            });
        }
        const message = result.state === 'rejected' ? 'Input Guard rejected the workflow input.'
            : result.state === 'review' ? 'Input Guard requires a review of the workflow input.' : 'Input Guard verification is unavailable. Resume to retry.';
        await this._fail(flow.id, message, result.state === 'rejected' ? 'failed' : 'paused');
        if (result.state === 'rejected') await this.inputGuard.discard(flow.quarantine);
    }
    _pollInputGuard(id, instanceId) {
        if (this.closed) return;
        clearTimeout(this.inputGuardPolls.get(id));
        const timer = setTimeout(() => {
            this.inputGuardPolls.delete(id);
            if (this.closed) return;
            void this._serialize(id, async () => {
                if (this.closed) return;
                const flow = await this.store.get(id);
                const instance = flow?.instances.find(item => item.id === instanceId);
                if (flow?.status === 'running' && !flow.pauseRequested && flow.currentInstanceId === instanceId && instance?.state === 'running') {
                    try { await this._inspectInput(flow, instance); }
                    catch (error) { await this._fail(id, error.message); }
                }
            }).catch(error => console.error('[roboflow] Input Guard status check failed:', error.message));
        }, this.inputGuardPollMs);
        timer.unref();
        this.inputGuardPolls.set(id, timer);
    }
    async reviewInputGuard(id, decision, actorId, reviewId) {
        if (!['approve', 'reject', 'recheck'].includes(decision)) throw invalid('Choose a workflow input review action.');
        return this._serialize(id, async () => {
            const flow = await this.store.get(id);
            if (!flow) throw missing();
            const review = flow.inputGuardReview;
            const recheck = decision === 'recheck';
            if (flow.status !== 'paused' || review?.status !== 'pending' || review.instanceId !== flow.currentInstanceId
                || !flow.instances.some(instance => instance.id === review.instanceId && instance.taskId === inputGuardNodeId)
                || (recheck ? hasObjectiveBinding(review, flow) : !hasObjectiveBinding(review, flow) || review.reviewId !== reviewId)) {
                throw Object.assign(invalid('The Input Guard review changed; reload before deciding.'), { statusCode: 409 });
            }
            try {
                if (recheck) await this.inputGuard.objective(flow.quarantine);
                else if (!await this.inputGuard.reviewMatches(flow.quarantine, review)) throw Error('Stale review');
            } catch {
                throw Object.assign(invalid('The Input Guard review changed. Reload before deciding.'), { statusCode: 409 });
            }
            if (recheck) {
                // Older snapshots need a new verdict. Loading a flow must remain read-only.
                await this.store.update(id, current => {
                    current.inputGuardReview.status = 'recheck';
                    delete current.inputGuardReviewRanges;
                    current.pauseRequested = false;
                });
                return this._resumeInstance(id, review.instanceId, CONTINUE_PROMPT);
            }
            await this.store.update(id, current => {
                current.inputGuardReview = { ...review, status: decision === 'approve' ? 'approved' : 'rejected', actorId,
                    decidedAt: new Date().toISOString() };
                delete current.inputGuardReviewRanges;
                const phase = current.instances.find(item => item.id === review.instanceId);
                phase.error = decision === 'reject' ? 'Input Guard review rejected the workflow input.' : null;
                if (decision === 'reject') phase.state = 'failed';
                current.error = phase.error;
                this._derive(current);
            });
            if (decision === 'reject') await this.inputGuard.discard(flow.quarantine);
            else {
                await this.store.update(id, current => {
                    current.instances.find(item => item.id === review.instanceId).state = 'queued';
                    this._derive(current);
                });
                await this._dispatch(id, review.instanceId);
            }
            return this.getFlow(id);
        });
    }
    async _startTask(robot, { skillSets = [], skills = [], taskType = 'simple', workflowCreator = false, allowsHumanInput = false, ...request }) {
        const start = (current, selection) => this.runtimeManager.startTask(current, taskType, { ...request, allowsHumanInput, skillPolicyRef: selection?.policyId,
            alaSessionId: selection?.policyId, ca: 'auto' });
        if (!this.skillsets) return start(robot);
        return this.skillsets.start(robot, { cwd: request.cwd, skillSets, skills, task: request.task, ca: 'auto', workflowCreator, allowsHumanInput }, start);
    }
    _releaseWorkstation(phase) {
        if (phase?.runtimeTaskId && ['browser', 'desktop'].includes(phase.executionType)) {
            this.runtimeManager.releaseWorkflowSession?.(phase.runtimeTaskId);
        }
    }
    async _fail(id, message, status = 'failed') {
        const flow = await this.store.get(id);
        if (!flow || flow.status === 'terminated') return;
        const active = flow.instances.filter(instance => !terminal(instance.state));
        if (!active.length) return;
        if (!flow.pauseRequested && active.some(instance => instance.creatorInstanceId)) {
            await this.store.update(id, current => {
                current.pauseRequested = true;
                for (const phase of current.instances) delete phase.systemRecovery;
            });
            await this.subflows.pauseChildren(flow);
        }
        const started = new Map();
        for (const instance of active) if (instance.runtimeTaskId) {
            if (status === 'failed') this._releaseWorkstation(instance);
            this.bindings.delete(instance.runtimeTaskId);
            const robot = await this.robotStore.get(instance.robotId);
            if (robot) {
                const runtime = this.runtimeManager.taskStatus?.(robot.id, instance.runtimeTaskId);
                if (runtime?.startedAt) started.set(instance.id, runtime.startedAt);
                try { await this.runtimeManager.stopTask(robot, EXECUTION_TASK_TYPES[instance.executionType], instance.runtimeTaskId); } catch { /* Runtime may already be terminal. */ } }
        }
        await this.store.update(id, current => {
            current.error = message; current.finishedAt = new Date().toISOString();
            for (const visit of current.instances) if (!terminal(visit.state)) {
                visit.startedAt ||= started.get(visit.id) || null;
                visit.state = status; visit.error = message; visit.endedAt = current.finishedAt;
            }
            current.status = deriveFlowStatus(current.instances);
        });
    }
    async pauseFlow(id) {
        return this._serialize(id, async () => {
            const flow = await this.store.get(id);
            if (!flow) throw missing();
            if (['pending', 'completed', 'failed', 'terminated'].includes(flow.status)) return this.getFlow(id);
            await this.store.update(id, current => {
                current.pauseRequested = true;
                for (const phase of current.instances) delete phase.systemRecovery;
            });
            await this.subflows.pauseChildren(flow);
            await this._fail(id, 'Paused by user', 'paused');
            return this.getFlow(id);
        });
    }
    async terminateFlow(id) {
        return this._serialize(id, async () => {
            const flow = await this.store.get(id);
            if (!flow) throw missing();
            // Persist the irreversible gate before stopping processes or visiting children.
            const refs = [];
            if (flow.quarantine && flow.inputGuardEnabled) {
                const { id: objectiveId, legacyWithdrawal, scanReferences, contractVersion, sha256 } = flow.quarantine;
                if (legacyWithdrawal) refs.push(legacyWithdrawal);
                else if (scanReferences) refs.push(...scanReferences);
                else if (contractVersion === 2) refs.push({ id: objectiveId, contractVersion, objectiveSha256: sha256 ?? null });
                else refs.push({ id: objectiveId });
            }
            await this.store.update(id, current => {
                if (current.quarantine && refs.length) current.quarantine.scanReferences = refs;
                current.status = 'terminated'; current.pauseRequested = true;
                for (const phase of current.instances) delete phase.systemRecovery;
                current.terminatedAt ||= new Date().toISOString();
                current.finishedAt = current.terminatedAt; current.error = null;
                if (current.humanInput?.status === 'pending') current.humanInput.status = 'cancelled';
                if (current.inputGuardReview?.status === 'pending') current.inputGuardReview.status = 'cancelled';
                delete current.inputGuardReviewRanges;
                for (const visit of current.instances) if (visit.state !== 'completed') {
                    visit.state = 'terminated'; visit.endedAt ||= current.finishedAt;
                }
            });
            const children = [...new Set(flow.instances.flatMap(item => item.childFlowIds || []))];
            if (flow.quarantine) {
                try {
                    const pending = [];
                    for (const ref of refs) {
                        if (!await this.inputGuard.discardObjectiveScan(ref.id, ref.identity, ref.objectiveSha256)) pending.push(ref);
                    }
                    await this.inputGuard.discard(flow.quarantine);
                    await this.store.update(id, current => {
                        if (pending.length) current.quarantine.scanReferences = pending;
                        else delete current.quarantine;
                    });
                } catch (error) {
                    console.error('[roboflow] terminated objective cleanup failed:', error.code || 'unavailable');
                }
            }
            const results = await Promise.allSettled(children.map(child => this.terminateFlow(child)));
            for (const visit of flow.instances) if (visit.runtimeTaskId && !['completed', 'failed'].includes(visit.state)) {
                this._releaseWorkstation(visit);
                this.bindings.delete(visit.runtimeTaskId);
                const robot = await this.robotStore.get(visit.robotId);
                if (robot) results.push(await Promise.resolve().then(() => this.runtimeManager.stopTask(
                    robot, EXECUTION_TASK_TYPES[visit.executionType], visit.runtimeTaskId))
                    .then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason })));
            }
            const failures = results.filter(result => result.status === 'rejected');
            if (failures.length) throw new Error(`Workflow terminated, but stopping execution failed: ${failures.map(item => item.reason.message).join('; ')}`);
            return this.getFlow(id);
        });
    }
    async pauseInstance(id, instanceId) {
        const flow = await this.store.get(id);
        if (!flow) throw missing();
        const instance = flow.instances.find(item => item.id === instanceId);
        if (!instance) throw Object.assign(invalid('task instance not found'), { statusCode: 404 });
        if (terminal(instance.state)) return this.getFlow(id);
        return this.pauseFlow(id);
    }
    async resumeFlow(id) {
        return this._serialize(id, async () => {
            const flow = await this.store.get(id);
            if (!flow) throw missing();
            if (flow.inputGuardReview?.status === 'pending') throw invalid('An administrator must decide the pending Input Guard review.');
            if (flow.humanInput?.status === 'pending') throw invalid('Answer the pending human-input question before resuming');
            await this.subflows.assertCanContinue(flow);
            if (!flow.instances.some(item => item.state === 'paused')) return this.getFlow(id);
            await this.store.update(id, current => { current.pauseRequested = false; });
            const errors = [];
            try { await this.subflows.resumeChildren(flow); } catch (error) { errors.push(error.message); }
            const results = await Promise.allSettled(flow.instances.filter(item => item.state === 'paused'
                && !isCoordinator(flow.graph.tasks.find(task => task.id === item.taskId)))
                .map(item => this._resumeInstance(id, item.id, CONTINUE_PROMPT, { retryScan: true })));
            errors.push(...results.filter(item => item.status === 'rejected').map(item => item.reason.message));
            await this.subflows.reconcile(id);
            if (errors.length) throw new Error(errors.join('; '));
            return this.getFlow(id);
        });
    }
    async messageInstance(id, instanceId, prompt) {
        const flow = await this.store.get(id);
        if (!flow) throw missing();
        const instance = flow.instances.find(item => item.id === instanceId);
        if (!instance) throw Object.assign(invalid('task instance not found'), { statusCode: 404 });
        if (terminal(instance.state) || !instance.runtimeTaskId) {
            throw Object.assign(invalid('only a running phase accepts a live prompt; continue it instead'), { liveOutcome: 'run_ended' });
        }
        const message = textField(prompt, 'prompt', 32768, true);
        const robot = await this.robotStore.get(instance.robotId);
        if (!robot) throw new Error('Robot is unavailable');
        const delivery = await this.runtimeManager.sendTaskMessage(robot, instance.runtimeTaskId, message);
        await this.store.writeOutput(id, instanceId, `\n${message.split(/\r?\n/).map(line => `you> ${line}`).join('\n')}\n\n`);
        return { ...delivery, flow: await this.getFlow(id) };
    }
    async resumeInstance(id, instanceId, prompt) {
        const flow = await this.store.get(id);
        const instance = flow?.instances.find(item => item.id === instanceId);
        if (instance && isCoordinator(flow.graph.tasks.find(task => task.id === instance.taskId))) return this.resumeFlow(id);
        return this._serialize(id, () => this._resumeInstance(id, instanceId, prompt, { retryScan: true }));
    }
    // Only a person or a Cron job sets retryScan. Restart recovery continues the saved scan.
    async _resumeInstance(id, instanceId, prompt, { humanInputId = null, answeredBy = '', retryScan = false } = {}) {
        const flow = await this.store.get(id);
        if (!flow) throw missing();
        if (flow.humanInput?.status === 'pending' && flow.humanInput.id !== humanInputId) throw invalid('Answer the pending human-input question before continuing');
        await this.subflows.assertCanContinue(flow);
        const instance = flow.instances.find(item => item.id === instanceId);
        if (!instance) throw Object.assign(invalid('task instance not found'), { statusCode: 404 });
        if (!['paused', 'completed', 'failed'].includes(instance.state)) throw invalid('only a paused, completed or failed phase can continue');
        const message = textField(prompt, 'prompt', 32768, false);
        if (flow.inputGuardReview?.status === 'pending') throw invalid('An administrator must decide the pending Input Guard review.');
        if (instance.taskId === inputGuardNodeId && instance.state === 'failed') throw invalid('This input was rejected. Start a new request.');
        // A failed launch can have a runtime task ID without an ALA session.
        // A new conversation can still execute this same phase using the saved graph and folder.
        const missingSession = instance.state === 'failed'
            && /\bENOENT: no such file or directory, open '[^'\n]+\/\.roboteam\/sessions\/[0-9a-f-]{36}\/config\.json'/u.test(instance.error || '');
        if (['paused', 'failed'].includes(instance.state) && (!instance.startedAt || instance.taskId === inputGuardNodeId || missingSession)
            && !isCoordinator(flow.graph.tasks.find(task => task.id === instance.taskId))) {
            this.bindings.delete(instance.runtimeTaskId);
            await this.store.update(id, current => {
                const phase = current.instances.find(item => item.id === instanceId);
                phase.state = 'queued'; phase.runtimeTaskId = null; phase.error = null; phase.endedAt = null;
                if (missingSession) {
                    Object.assign(phase, { robotId: null, robotName: null, startedAt: null, sessionUrl: null });
                    delete phase.availabilityAttempts;
                }
                delete phase.systemRecovery;
                current.currentInstanceId = instanceId; current.pauseRequested = false; this._derive(current);
            });
            await this._dispatch(id, instanceId, message, { retryScan });
            return this.getFlow(id);
        }
        const robot = await this.robotStore.get(instance.robotId);
        if (!robot) throw new Error('Robot is unavailable');
        const previous = { runtimeTaskId: instance.runtimeTaskId, state: instance.state, error: instance.error, endedAt: instance.endedAt, systemRecovery: instance.systemRecovery };
        const runtimeTaskId = crypto.randomUUID();
        await this.store.update(id, current => {
            const visit = current.instances.find(item => item.id === instanceId);
            if (humanInputId) current.humanInput = { ...current.humanInput, status: 'answered', answer: message.slice('My answer to your question is: '.length), answeredAt: new Date().toISOString(), answeredBy };
            visit.runtimeTaskId = runtimeTaskId; visit.state = 'running'; visit.error = null; visit.endedAt = null;
            delete visit.systemRecovery;
            current.status = deriveFlowStatus(current.instances); current.finishedAt = null; current.error = null; current.pauseRequested = false;
        });
        this.bindings.set(runtimeTaskId, { flowId: id, instanceId, manual: true });
        try {
            await this.runtimeManager.resumeTask(robot, previous.runtimeTaskId, message, { runtimeTaskId, workflowInstanceId: instanceId });
        } catch (error) {
            this.bindings.delete(runtimeTaskId);
            await this.store.update(id, current => {
                const visit = current.instances.find(item => item.id === instanceId);
                if (humanInputId) current.humanInput = flow.humanInput;
                visit.runtimeTaskId = previous.runtimeTaskId; visit.state = previous.state; visit.error = previous.error; visit.endedAt = previous.endedAt;
                if (previous.systemRecovery) visit.systemRecovery = true;
                current.status = deriveFlowStatus(current.instances);
                if (current.status !== 'running') current.finishedAt = current.finishedAt || new Date().toISOString();
            }).catch(() => {});
            throw error;
        }
        if (message) await this.store.writeOutput(id, instanceId, `\n${message.split(/\r?\n/).map(line => `you> ${line}`).join('\n')}\n\n`);
        return this.getFlow(id);
    }
    async _completed(binding, event) {
        const flow = await this.store.get(binding.flowId);
        if (!flow || flow.status === 'terminated') return;
        const instance = flow.instances.find(item => item.id === binding.instanceId);
        if (!instance || (terminal(instance.state) && !(event.forcedFailure && instance.state === 'paused'))) return;
        if (event.forcedFailure && event.state === 'failed') {
            await this.store.update(flow.id, current => {
                const visit = current.instances.find(item => item.id === instance.id);
                visit.state = 'failed'; visit.error = event.error; visit.endedAt = new Date().toISOString();
                if (current.humanInput?.runtimeTaskId === event.taskId) current.humanInput = null;
                current.error = event.error;
                this._derive(current);
            });
            this._releaseWorkstation(instance);
            return;
        }
        if (event.state === 'failed') await recordWorkflowAlaFailure(this, flow, instance, event, { replacementStatus: 'none' });
        if (flow.humanInput?.status === 'pending' || (terminal(flow.status) && !binding.manual)) return;
        if (event.systemInterruption && !flow.pauseRequested) {
            await this.store.update(flow.id, current => {
                const visit = current.instances.find(item => item.id === instance.id);
                visit.state = 'paused'; visit.systemRecovery = true;
                visit.error = 'interrupted by service restart'; visit.endedAt = new Date().toISOString();
                this._derive(current);
            });
            return;
        }
        if (await retryUnavailablePhase(this, flow, instance, event)) return;
        if (event.state === 'paused') return this._fail(flow.id, event.error || `Task ${instance.taskId} paused`, 'paused');
        if (event.state !== 'completed' || event.error) return this._fail(flow.id, event.error || `Task ${instance.taskId} ${event.state}`, 'failed');
        const node = flow.graph.tasks.find(task => task.id === instance.taskId);
        await this.store.writeOutput(flow.id, instance.id, event.result || '', 'result');
        const outgoing = flow.graph.edges.filter(edge => edge.sourceTaskId === instance.taskId);
        let plan, edge;
        try {
            plan = node.creator ? await this.subflows.plan(flow, instance, event.result) : null;
            edge = plan?.edge || (outgoing.length > 1 ? parseRoute(event.result, flow.graph, instance.taskId).edge : outgoing[0]);
        } catch (error) {
            if (await retryWorkflowResponse(this, flow, instance, error)) return;
            throw error;
        }
        await this._advance(flow.id, instance.id, edge, plan);
    }
    async _advance(id, instanceId, edge, plan = null, { deferred = 0, awaitingReview = 0, reviewItems = [] } = {}) {
        const updated = await this.store.update(id, current => {
            const visit = current.instances.find(item => item.id === instanceId);
            visit.state = 'completed'; visit.endedAt = new Date().toISOString(); visit.nextEdgeId = edge?.id || null;
            if (deferred > 0) visit.inputGuardDeferred = deferred;
            if (awaitingReview > 0) visit.inputGuardAwaitingReview = awaitingReview;
            if (reviewItems.length) {
                visit.inputGuardRejected = reviewItems.filter(item => item.state === 'rejected').length;
                current.inputGuardIntakeReviewItems = reviewItems.map(item => ({ ...item, instanceId }));
            }
            delete visit.systemRecovery;
            if (edge) {
                const next = this._instance(edge.targetTaskId, current.instances.length);
                current.instances.push(next); current.currentInstanceId = next.id;
                if (plan?.plans) this.subflows.createChildren(current, visit, next, plan);
            }
            this._derive(current);
        });
        this._releaseWorkstation(updated.instances.find(visit => visit.id === instanceId));
        if (edge) await this._dispatch(id);
    }
    onRuntimeTaskEvent(event) {
        // Admission and other observation-only events are for Live Sessions.
        if (!OBSERVED_TASK_EVENTS.has(event?.kind)) return;
        if (event.kind === 'progress' && event.replayed) return;
        const generation = this.generations.get(event?.taskId);
        if (generation) { if (event.kind === 'terminal') { this.generations.delete(event.taskId); event.state === 'completed' && !event.error ? generation.resolve(event.result) : generation.reject(new Error(event.error || 'Graph generation failed')); } return; }
        const binding = this.bindings.get(event?.taskId);
        if (!binding) return;
        if (event.kind === 'terminal') this.bindings.delete(event.taskId);
        void this._serialize(binding.flowId, async () => {
            const flow = await this.store.get(binding.flowId);
            if (!flow || flow.status === 'terminated') return;
            const visit = flow.instances.find(item => item.id === binding.instanceId);
            if (!visit || visit.runtimeTaskId !== event.taskId) return;
            if (event.kind === 'terminal') this.robotStore.executionHistory?.record({
                robotId: visit.robotId, taskId: event.taskId,
                state: flow.humanInput?.status === 'pending' && !event.forcedFailure ? 'paused' : event.state,
                endedAt: new Date().toISOString(), error: event.error,
                failure: event.state === 'failed' && !event.forcedFailure ? event.availabilityFailure : null,
                workflow: { id: flow.id, name: flow.workflowName, instanceId: visit.id,
                    phaseName: flow.graph.tasks.find(node => node.id === visit.taskId)?.name || visit.taskId },
            });
            if (event.kind === 'agent') return this.store.update(flow.id, current => {
                const phase = current.instances.find(item => item.id === binding.instanceId);
                if (phase) Object.assign(phase, { codingAgent: event.agent, model: event.model || null, effort: event.effort || null });
            });
            if (event.kind === 'terminal' && event.forcedFailure) return this._completed(binding, event);
            if (flow.humanInput?.status === 'pending' && flow.humanInput.runtimeTaskId === event.taskId) {
                if (event.kind === 'progress') await this.store.writeOutput(flow.id, visit.id, event.chunk, 'log', { assistant: event.outputKind === 'assistant', complete: event.outputComplete, outputId: event.outputId });
                if (event.kind === 'terminal') {
                    let outputUnavailable = false;
                    try { await this.store.writeOutput(flow.id, visit.id, event.result || '', 'result'); }
                    catch { outputUnavailable = true; }
                    await this.store.update(flow.id, current => {
                        current.humanInput.executionEnded = true;
                        const phase = current.instances.find(item => item.id === visit.id);
                        phase.state = 'paused'; phase.endedAt = new Date().toISOString();
                        if (outputUnavailable) phase.outputUnavailable = true;
                        current.status = 'paused';
                    });
                }
                return;
            }
            if (terminal(flow.status) && !binding.manual) return;
            if (event.kind === 'progress') await this.store.writeOutput(flow.id, binding.instanceId, event.chunk, 'log', { assistant: event.outputKind === 'assistant', complete: event.outputComplete, outputId: event.outputId });
            else if (event.kind === 'state') await this.store.update(flow.id, current => {
                const instance = current.instances.find(item => item.id === binding.instanceId);
                if (instance && !terminal(instance.state)) { instance.state = event.state; instance.startedAt ||= new Date().toISOString(); }
            });
            else if (event.kind === 'terminal') await this._completed(binding, event);
        }).catch(error => this._serialize(binding.flowId, () => this._fail(binding.flowId, error.message)).catch(() => {}));
    }
    async listFlows({ folder } = {}) {
        return (await this.store.list()).filter(flow => !folder || flow.folder === folder)
            .map(({ quarantine, inputGuardReviewRanges, inputGuardIntakeReviewItems, ...flow }) => {
                if (flow.inputGuardReview) {
                    const { reviewId, objectiveDigest, resultDigest, contextDigest, policyId, analysisId, ...review } = flow.inputGuardReview;
                    flow.inputGuardReview = review;
                }
                return flow;
            });
    }
    async requestHumanInput(runtimeTaskId, input) {
        const binding = this.bindings.get(runtimeTaskId);
        if (!binding) throw invalid('This workflow execution is no longer active');
        const question = textField(input?.question, 'question', 8000, true);
        if (!Array.isArray(input.options) || input.options.length !== 3) throw invalid('Exactly three options are required');
        const options = input.options.map(option => textField(option, 'option', 2000, true));
        if (new Set(options).size !== 3) throw invalid('Options must be distinct');
        return this._serialize(binding.flowId, async () => {
            const flow = await this.store.get(binding.flowId);
            const instance = flow?.instances.find(item => item.id === binding.instanceId);
            if (!instance || instance.runtimeTaskId !== runtimeTaskId
                || !flow.graph.tasks.find(task => task.id === instance.taskId)?.allowsHumanInput) throw invalid('Human input is not allowed for this execution');
            if (flow.humanInput?.status === 'pending') {
                if (flow.humanInput.runtimeTaskId === runtimeTaskId && flow.humanInput.question === question
                    && JSON.stringify(flow.humanInput.options) === JSON.stringify(options)) return { id: flow.humanInput.id };
                throw invalid('A human-input question is already pending');
            }
            if (flow.status !== 'running' || terminal(instance.state) || flow.pauseRequested) throw invalid('This workflow execution is no longer active');
            const request = { id: crypto.randomUUID(), instanceId: instance.id, runtimeTaskId, question, options,
                status: 'pending', executionEnded: false, createdAt: new Date().toISOString() };
            await this.store.update(flow.id, current => {
                current.humanInput = request;
                current.status = 'paused'; current.finishedAt = request.createdAt; current.error = null;
                const visit = current.instances.find(item => item.id === instance.id);
                visit.startedAt ||= request.createdAt;
                visit.state = 'paused'; visit.endedAt = request.createdAt;
            });
            return { id: request.id };
        });
    }
    async answerHumanInput(id, input, actorId = '') {
        return this._serialize(id, async () => {
            const flow = await this.store.get(id);
            if (!flow) throw missing();
            const request = flow.humanInput;
            if (request?.status !== 'pending' || input?.requestId !== request.id) throw Object.assign(invalid('This question is no longer waiting for an answer'), { statusCode: 409 });
            if (!request.executionEnded) throw Object.assign(invalid('The robot is still finishing its current execution. Try again shortly.'), { statusCode: 409 });
            const choice = input.option;
            if (!Number.isInteger(choice) || choice < 0 || choice > 3) throw invalid('Choose one of the four answer options');
            const answer = choice === 3 ? textField(input.text, 'answer', 32000, true) : request.options[choice];
            return this._resumeInstance(id, request.instanceId, `My answer to your question is: ${answer}`, { humanInputId: request.id, answeredBy: actorId });
        });
    }
    async getFlow(id, { logMode = 'none', includeInputGuardContext = false } = {}) {
        const flow = await this.store.get(id);
        if (!flow) throw missing();
        for (const instance of flow.instances) {
            if (instance.childFlowIds) instance.subflows = await Promise.all(instance.childFlowIds.map(async childId => {
                const child = await this.store.get(childId);
                return child ? { id: child.id, workflowName: child.workflowName, status: child.status, error: child.error,
                    elapsedMs: child.elapsedMs, activeSince: child.activeSince, createdAt: child.createdAt, finishedAt: child.finishedAt }
                    : { id: childId, status: 'unavailable' };
            }));
            if (instance.state === 'completed' && instance.taskId !== inputGuardNodeId) {
                try { instance.finalResponse = await this.store.readOutput(id, instance.id, 'result'); }
                catch { instance.outputUnavailable = true; }
            }
            if (logMode !== 'none') {
                try { const log = await this.store.readOutput(id, instance.id); instance.log = logMode === 'tail' ? log.slice(-8192) : log; }
                catch { instance.outputUnavailable = true; }
            }
        }
        if (flow.status === 'completed') flow.result = flow.instances.at(-1)?.finalResponse || '';
        const review = flow.inputGuardReview;
        if (includeInputGuardContext && flow.status === 'paused' && review?.status === 'pending' && !hasObjectiveBinding(review, flow)) {
            review.recheckRequired = true;
        } else if (includeInputGuardContext && flow.status === 'paused' && review?.status === 'pending') {
            const objective = await this.inputGuard.objective(flow.quarantine).catch(() => null);
            if (objective !== null && this.store.getSync(id)?.revision === flow.revision) {
                const excerpts = objectiveReviewExcerpts(objective, flow.inputGuardReviewRanges ?? []);
                review.excerpts = excerpts;
                if (!excerpts.length || review.reasons.some(reason => !excerpts.some(excerpt => excerpt.reason === reason))) {
                    review.objective = objective;
                }
            }
        }
        if (review) {
            delete review.objectiveDigest;
            delete review.resultDigest;
            delete review.contextDigest;
            delete review.policyId;
            delete review.analysisId;
        }
        if (review && !includeInputGuardContext) delete review.reviewId;
        delete flow.quarantine;
        delete flow.inputGuardReviewRanges;
        delete flow.inputGuardIntakeReviewItems;
        return flow;
    }
    subscribeFlow(id, listener) {
        return this.store.subscribe(event => {
            if (event.kind === 'close' || event.flowId === id || (event.kind === 'flow' && event.parentFlowId === id)) listener(event);
        });
    }
    async getInvocationLog(id, instanceId) {
        try { return await this.store.readOutput(id, instanceId); }
        catch (error) {
            if (error.code === 'ENOENT') return '';
            throw error;
        }
    }
    async generationCwd(folder) {
        if (folder) return this.runtimeManager.resolveCwd(folder);
        let directory = await this.runtimeManager.resolveCwd(this.workspaceRoot);
        for (const segment of ['.roboteam', 'roboflow-generation']) {
            directory = path.join(directory, segment);
            await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
            const stat = await fs.lstat(directory);
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe graph generation directory');
        }
        return this.runtimeManager.resolveCwd(directory);
    }
    async generateWorkflow(input, { signal } = {}) {
        const description = textField(input.description, 'description', 32768, true);
        const catalog = await this.catalog();
        const robot = await this.robotStore.getDefault();
        if (!robot) throw new Error('Default robot is unavailable');
        const cwd = await this.generationCwd(input.folder);
        const runtimeTaskId = crypto.randomUUID();
        let resolve, reject;
        const completed = new Promise((res, rej) => { resolve = res; reject = rej; });
        void completed.catch(() => {});
        this.generations.set(runtimeTaskId, { resolve, reject });
        const abort = () => { this.generations.delete(runtimeTaskId); try { Promise.resolve(this.runtimeManager.stopTask(robot, 'simple', runtimeTaskId)).catch(() => {}); } catch { /* Already stopped. */ } reject(new Error('Graph generation cancelled')); };
        signal?.addEventListener('abort', abort, { once: true });
        try {
            signal?.throwIfAborted();
            await this._startTask(robot, { cwd, task: description, runtimeTaskId, skillSets: [], systemPrompt: generationPrompt(catalog) });
            const graph = normalizeWorkflow({ ...parseWorkflowResponse(await completed, { generation: true }), defaultObjective: description });
            const known = new Set(catalog.skillsets.map(set => set.id));
            if (graph.tasks.some(task => task.skillsets.some(id => !known.has(id)))) throw invalid('Generated graph contains an unknown skillset');
            return { graph, coverage: coverage(graph, await this.robotStore.list()), diagnostics: [...catalog.diagnostics, ...graphDiagnostics(graph)] };
        } finally { this.generations.delete(runtimeTaskId); signal?.removeEventListener('abort', abort); }
    }
    // Browser-facing generation: start returns immediately with an id and the
    // page polls generationInfo every couple of seconds for live task logs.
    // Generation only creates a new workflow from the user's prompt; it never revises one being edited.
    async startGeneration(input) {
        const description = textField(input.description, 'description', 32768, true);
        const catalog = await this.catalog();
        const robot = await this.robotStore.getDefault();
        if (!robot) throw new Error('Default robot is unavailable');
        const cwd = await this.generationCwd(input.folder);
        const record = { id: crypto.randomUUID(), runtimeTaskId: crypto.randomUUID(), robotId: robot.id,
            status: 'running', graph: null, error: null, startedAt: new Date().toISOString(), catalog };
        this.generationTasks.set(record.id, record);
        void this._runGeneration(record, robot, cwd, description).catch(() => {});
        return { id: record.id };
    }
    async _runGeneration(record, robot, cwd, description) {
        let resolve, reject;
        const completed = new Promise((res, rej) => { resolve = res; reject = rej; });
        void completed.catch(() => {});
        this.generations.set(record.runtimeTaskId, { resolve, reject });
        try {
            await this._startTask(robot, { cwd, task: description, runtimeTaskId: record.runtimeTaskId, skillSets: [],
                systemPrompt: generationPrompt(record.catalog) });
            const parsed = parseWorkflowResponse(await completed, { generation: true });
            if (record.status === 'cancelled') return;
            const graph = normalizeWorkflow({ ...parsed, defaultObjective: description });
            const known = new Set(record.catalog.skillsets.map(set => set.id));
            if (graph.tasks.some(task => task.skillsets.some(id => !known.has(id)))) throw invalid('Generated graph contains an unknown skillset');
            record.graph = { ...graph, coverage: coverage(graph, await this.robotStore.list()),
                diagnostics: [...record.catalog.diagnostics, ...graphDiagnostics(graph)] };
            record.status = 'completed';
        } catch (error) {
            if (record.status !== 'cancelled') { record.status = 'failed'; record.error = error.message; }
        } finally {
            this.generations.delete(record.runtimeTaskId);
            delete record.catalog;
        }
    }
    generationInfo(id) {
        const record = this.generationTasks.get(id);
        if (!record) return null;
        const log = (this.runtimeManager?.taskStatus?.(record.robotId, record.runtimeTaskId)?.logTail || '').slice(-256 * 1024);
        const info = { id: record.id, status: record.status, log, graph: record.graph, error: record.error };
        if (terminal(record.status)) this.generationTasks.delete(id);
        return info;
    }
    cancelGeneration(id) {
        const record = this.generationTasks.get(id);
        if (!record) return null;
        if (record.status === 'running') {
            record.status = 'cancelled';
            record.error = 'Graph generation cancelled';
            this.generations.get(record.runtimeTaskId)?.reject(new Error(record.error));
            try { Promise.resolve(this.runtimeManager?.stopTask?.({ id: record.robotId }, 'simple', record.runtimeTaskId)).catch(() => {}); } catch { /* Runtime may already be terminal. */ }
        }
        const info = { id: record.id, status: record.status, graph: record.graph, error: record.error };
        this.generationTasks.delete(id);
        return info;
    }
    async close() {
        this.closed = true;
        for (const timer of this.inputGuardPolls.values()) clearTimeout(timer);
        this.inputGuardPolls.clear();
        clearInterval(this.recoveryTimer); this.recoveryTimer = null;
        await this.recoveryPending?.catch(() => {});
        this.store.closeObservers(); await this.scheduler.close();
        clearTimeout(this.presetTimer); this.presetWake?.(); await this.presetReady?.catch(() => {});
        this.store.onStatusChange = null;
        for (const generation of this.generations.values()) generation.reject(new Error('Service stopped'));
        this.generations.clear(); this.generationTasks.clear();
        await Promise.allSettled(this.chains.values()); this.bindings.clear(); this.database.close();
    }
}
