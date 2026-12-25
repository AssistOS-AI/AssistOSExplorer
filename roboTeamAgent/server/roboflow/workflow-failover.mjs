import { recordWorkflowAlaFailure } from '../robot-ala-failures.mjs';
import { availabilityFailure, FAILOVER_INSTRUCTION } from '../availability-failure.mjs';
import { matchRobot } from './skill-matching.mjs';
import { robotCodingAgents, GUI_CODING_AGENTS } from '../coding-agents.mjs';

export function phaseRobots(robots, flow, node, instance) {
    const tried = new Set((instance.availabilityAttempts || []).map(attempt => attempt.robotId));
    const mode = flow.graph.kind === 'default' ? flow.executionType : node.executionType;
    return robots.filter(robot => !tried.has(robot.id)
        && (!flow.restrictToRobot || robot.id === flow.restrictToRobot)
        && (flow.graph.kind !== 'default' || robot.name === 'default') && matchRobot(robot, node)
        && (mode === 'terminal' || GUI_CODING_AGENTS.some(agent => robotCodingAgents(robot).includes(agent))));
}

export async function retryUnavailablePhase(service, flow, instance, event) {
    const failure = availabilityFailure(event.availabilityFailure);
    if (!failure || event.state !== 'failed' || event.forcedFailure || flow.pauseRequested
        || flow.status !== 'running' || flow.humanInput?.status === 'pending' || service.closed) return false;
    const attempt = { robotId: instance.robotId, robotName: instance.robotName, runtimeTaskId: instance.runtimeTaskId,
        failure, endedAt: new Date().toISOString() };
    const attempts = [...(instance.availabilityAttempts || []), attempt];
    const node = flow.graph.tasks.find(task => task.id === instance.taskId);
    const candidates = phaseRobots(await service.robotStore.list(), flow, node, { ...instance, availabilityAttempts: attempts });
    await service.store.update(flow.id, current => {
        const visit = current.instances.find(item => item.id === instance.id);
        visit.availabilityAttempts = attempts;
        if (candidates.length) Object.assign(visit, { state: 'queued', runtimeTaskId: null, robotId: null, robotName: null,
            startedAt: null, endedAt: null, error: null, sessionUrl: null, codingAgent: null, model: null, effort: null });
    });
    if (!candidates.length) return false;
    service._releaseWorkstation(instance);
    await service.store.writeOutput(flow.id, instance.id,
        `\nCoding agent unavailable (${failure.category}); retrying this phase on another matching robot.\n`);
    await recordWorkflowAlaFailure(service, flow, instance, event);
    const replacement = await service._dispatch(flow.id, instance.id, FAILOVER_INSTRUCTION);
    await recordWorkflowAlaFailure(service, flow, instance, event, { replacement, replacementStatus: 'none' });
    return true;
}
