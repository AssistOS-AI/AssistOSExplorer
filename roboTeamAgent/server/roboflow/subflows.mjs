import { parseWorkflowResponse, routeFromResponse, workflowResponseContext } from './result-parser.mjs';
import { hasCreators, isCoordinator, invalid, textField, workflowCatalogEntry, runProblems, assertRunnable } from './graph.mjs';
import { EXECUTION_TYPES } from './constants.mjs';
import { responseError } from './markdown-response.mjs';

const paused = state => state === 'paused';
const finished = state => ['completed', 'failed', 'terminated'].includes(state);
export const CONTINUE_PROMPT = 'Continue where you left off';

export class Subflows {
    constructor(service) { this.service = service; }
    async catalog() {
        return (await this.service.registry.list()).filter(graph => !hasCreators(graph) && !graph.tasks.some(isCoordinator) && !runProblems(graph).length)
            .map(graph => { const { tasks, ...entry } = workflowCatalogEntry(graph); return entry; });
    }
    async plan(flow, instance, output) {
        const response = parseWorkflowResponse(output);
        const { edge } = routeFromResponse(response, flow.graph, instance.taskId);
        if (!isCoordinator(flow.graph.tasks.find(task => task.id === edge.targetTaskId))) return { edge };
        if (flow.parentFlowId) throw invalid('Sub-workflows cannot delegate workflows');
        const after = flow.graph.edges.find(item => item.id === response.afterWorkflowsEdgeId && item.sourceTaskId === edge.targetTaskId);
        if (!after) throw responseError(`afterWorkflowsEdgeId must leave Run workflows; choose one of: ${flow.graph.edges.filter(item => item.sourceTaskId === edge.targetTaskId).map(item => item.id).join(', ')}`);
        if (!Array.isArray(response.workflows) || response.workflows.length < 1 || response.workflows.length > 100) throw responseError('workflows must contain 1 to 100 child records; start each record with # workflow followed by its workflowTypeId');
        const plans = [];
        for (const [index, item] of response.workflows.entries()) {
            if (!item || typeof item.workflowTypeId !== 'string' || !item.workflowTypeId.trim()) throw responseError(`workflows[${index}].workflowTypeId is required and must be a nonempty string`);
            const graph = await this.service.registry.get(item.workflowTypeId);
            if (!graph || hasCreators(graph) || graph.tasks.some(isCoordinator)) throw invalid('Child workflow must exist and contain no tasks that allow sub-flows');
            assertRunnable(graph);
            if (graph.kind === 'default' ? !EXECUTION_TYPES.includes(item.executionType) : item.executionType !== undefined) throw responseError(`workflows[${index}].executionType ${graph.kind === 'default' ? `must be one of: ${EXECUTION_TYPES.join(', ')}` : 'must be omitted for a non-default child workflow'}`);
            let objective;
            try { objective = textField(item.prompt, 'child prompt', 32768, true); }
            catch { throw responseError(`workflows[${index}].prompt must be nonempty text of at most 32768 characters; place it after the # workflow heading`); }
            // Independent batches record an unavailable child at dispatch instead of failing the creator.
            // Dispatch still enforces the exact inherited robot restriction.
            if (!flow.graph.tasks.find(task => task.id === instance.taskId)?.continueOnChildFailure) await this.service.assertRestrictedRobot(graph, item.executionType, flow.restrictToRobot);
            plans.push({ graph, objective,
                ...(graph.kind === 'default' ? { executionType: item.executionType } : {}) });
        }
        return { edge, afterEdgeId: after.id, plans };
    }
    // Called inside the parent transaction: child IDs and their graph snapshots commit together.
    createChildren(flow, creator, coordinator, plan) {
        const { store } = this.service;
        coordinator.creatorInstanceId = creator.id;
        coordinator.afterEdgeId = plan.afterEdgeId;
        coordinator.continueOnChildFailure = flow.graph.tasks.find(task => task.id === creator.taskId)?.continueOnChildFailure === true;
        let previousChildFlowId = null;
        coordinator.childFlowIds = plan.plans.map(({ graph, ...input }) => {
            const prepared = this.service.securityFirewall.prepareRun(graph, input);
            const child = store.createRecord(prepared.graph, { ...prepared.input, folder: flow.folder, createdBy: flow.createdBy, ownerPrincipal: flow.ownerPrincipal || null,
                ...(flow.restrictToRobot ? { restrictToRobot: flow.restrictToRobot } : {}), parentFlowId: flow.id, parentInstanceId: coordinator.id, creatorInstanceId: creator.id });
            child.previousChildFlowId = previousChildFlowId;
            child.previousChildFailureAllowed = coordinator.continueOnChildFailure;
            child.status = 'pending'; child.activeSince = null;
            store.saveSync(child);
            previousChildFlowId = child.id;
            return child.id;
        });
        creator.childFlowIds = coordinator.childFlowIds;
    }
    async dispatch(flow, instance) {
        if (!instance.childFlowIds?.length) throw invalid('Run workflows has no creator plan');
        await this.service.store.update(flow.id, current => {
            const visit = current.instances.find(item => item.id === instance.id);
            visit.state = 'running'; visit.startedAt ||= new Date().toISOString();
        });
        await this.reconcile(flow.id);
    }
    async reconcile(id) {
        const { store } = this.service;
        let flow = await store.get(id);
        if (!flow || flow.status === 'terminated' || flow.pauseRequested) return;
        for (const visit of flow.instances.filter(item => item.childFlowIds?.length && item.creatorInstanceId && item.state !== 'completed')) {
            let children = await Promise.all(visit.childFlowIds.map(child => store.get(child)));
            if (children.some(child => !child)) throw new Error('Child workflow record is unavailable');
            const accepted = child => child.status === 'completed' || visit.continueOnChildFailure === true && ['failed','terminated'].includes(child.status);
            const next = children.find(child => !accepted(child));
            if (next?.status === 'pending') {
                await this.service._serialize(next.id, async () => {
                    const child = await store.get(next.id);
                    if (child.status !== 'pending') return;
                    await store.update(child.id, current => {
                        const first = this.service._instance(current.graph.entryTaskId, 0);
                        current.instances.push(first); current.currentInstanceId = first.id;
                        current.status = 'running'; current.error = null; current.finishedAt = null;
                    });
                    await this.service._dispatch(child.id);
                });
                children = await Promise.all(visit.childFlowIds.map(child => store.get(child)));
            }
            if (children.every(accepted)) {
                const outcomes = children.map(child => ({ flowId: child.id, workflowTypeId: child.workflowTypeId,
                    status: child.status, error: child.error }));
                await store.writeOutput(id, visit.id, JSON.stringify(outcomes), 'result');
                const edge = flow.graph.edges.find(item => item.id === visit.afterEdgeId && item.sourceTaskId === visit.taskId);
                if (!edge) throw invalid('Saved continuation edge is unavailable');
                await this.service._advance(id, visit.id, edge);
            } else {
                const active = children.some(child => ['queued', 'starting', 'running', 'pausing'].includes(child.status));
                const failed = children.find(child => ['failed', 'terminated'].includes(child.status));
                const state = active ? 'running' : children.some(child => paused(child.status)) ? 'paused' : failed ? 'failed' : 'running';
                const systemRecovery = state === 'paused' && children.some(child => !child.pauseRequested && child.humanInput?.status !== 'pending'
                    && child.instances.some(phase => phase.state === 'paused' && phase.systemRecovery));
                const error = state === 'failed' ? `Sub-workflow ${failed.id} failed: ${failed.error || 'Execution failed'}` : null;
                if (visit.state !== state || visit.error !== error || Boolean(visit.systemRecovery) !== systemRecovery) await store.update(id, current => {
                    const phase = current.instances.find(item => item.id === visit.id);
                    phase.state = state; phase.error = error;
                    if (systemRecovery) phase.systemRecovery = true;
                    else delete phase.systemRecovery;
                    phase.endedAt = state === 'running' ? null : new Date().toISOString();
                    this.service._derive(current);
                    if (current.status === 'failed') current.error = error;
                });
            }
            flow = await store.get(id);
        }
    }
    async results(ids) {
        return Promise.all(ids.map(async id => {
            const child = await this.service.getFlow(id);
            return { flowId: child.id, workflowTypeId: child.workflowTypeId, status: child.status,
                error: child.error, result: workflowResponseContext(child.result, child.graph, child.instances.at(-1)?.taskId).response };
        }));
    }
    async pauseChildren(flow) {
        const ids = flow.instances.filter(item => item.creatorInstanceId).flatMap(item => item.childFlowIds || []);
        await Promise.all(ids.map(async id => {
            const child = await this.service.store.get(id);
            if (child && child.status !== 'pending' && !finished(child.status)) await this.service.pauseFlow(id);
        }));
    }
    async resumeChildren(flow) {
        const ids = [];
        for (const visit of flow.instances.filter(item => item.creatorInstanceId && paused(item.state))) {
            for (const id of visit.childFlowIds || []) {
                const child = await this.service.store.get(id);
                if (child?.status === 'completed'
                    || (visit.continueOnChildFailure === true && ['failed','terminated'].includes(child?.status))) continue;
                if (child && paused(child.status)) ids.push(id);
                break;
            }
        }
        const results = await Promise.allSettled(ids.map(async id => {
            const child = await this.service.store.get(id);
            if (child && paused(child.status)) await this.service.resumeFlow(id);
        }));
        const errors = results.filter(item => item.status === 'rejected').map(item => item.reason.message);
        if (errors.length) throw new Error(errors.join('; '));
    }
    async assertCanContinue(flow) {
        if (flow.status === 'terminated') throw invalid('Terminated workflows cannot be continued');
        if (!flow.parentFlowId) return;
        const parent = await this.service.store.get(flow.parentFlowId);
        if (!parent || parent.pauseRequested) throw invalid('Resume the parent workflow before continuing this child');
        // Previously dispatched parallel children cannot acquire a new execution order retroactively.
        if (!Object.hasOwn(flow, 'previousChildFlowId')) return;
        const visit = parent.instances.find(item => item.id === flow.parentInstanceId);
        const ids = visit?.childFlowIds || [];
        const index = ids.indexOf(flow.id);
        if (index < 0) throw invalid('Child workflow is not in its parent sequence');
        for (const id of ids.slice(0, index)) {
            const status = (await this.service.store.get(id))?.status;
            if (status !== 'completed' && !(visit.continueOnChildFailure === true && ['failed','terminated'].includes(status))) {
                throw invalid('Complete the preceding sub-workflow first');
            }
        }
        for (const id of ids.slice(index + 1)) {
            if ((await this.service.store.get(id))?.status !== 'pending') throw invalid('A later sub-workflow has already started');
        }
    }
}
