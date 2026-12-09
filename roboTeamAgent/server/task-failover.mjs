import crypto from 'node:crypto';
import { availabilityFailure, FAILOVER_INSTRUCTION } from './availability-failure.mjs';
import { robotCodingAgents, GUI_CODING_AGENTS } from './coding-agents.mjs';

// Workflow retries belong to RoboFlow, which also owns phase binding and pause/termination rules.
// A caller can pin a direct task to its robot. A pinned task, and any continuation of it, is never moved: on a native
// availability failure it stays failed.
export async function retryUnavailableTask(manager, robot, task) {
    if (!availabilityFailure(task.availabilityFailure) || task.request.workflowRunId || task.replacement
        || task.request.failoverPromptUnavailable || task.request.pinRobot === true) return false;
    const allowed = () => task.state === 'failed' && !task.cancelRequested && !manager.shuttingDown
        && !manager.deletedRobots.has(robot.id) && !manager.manualControl.has(robot.id);
    if (!allowed() || !manager.robotStore || !manager.skillsets?.policies.copyForFailover) return false;
    const tried = [...new Set([...(task.request.availabilityAttemptedRobots || []), robot.id])];
    const agent = task.request.ca && task.request.ca !== 'auto' ? task.request.ca
        : task.request.model ? task.codingAgent?.agent : null;
    if (task.request.model && !agent) return false;
    const candidates = (await manager.robotStore.list()).filter(candidate => !tried.includes(candidate.id)
        && !manager.deletedRobots.has(candidate.id) && !manager.manualControl.has(candidate.id)
        && (!agent || robotCodingAgents(candidate).includes(agent))
        && (task.type === 'simple' || GUI_CODING_AGENTS.some(name => robotCodingAgents(candidate).includes(name))));
    candidates.sort((a, b) => Number(manager.guiBusy(a.id)) - Number(manager.guiBusy(b.id)));
    for (const candidate of candidates) {
        if (!allowed()) return false;
        const id = crypto.randomUUID();
        let compatible;
        try {
            compatible = await manager.skillsets.policies.copyForFailover(robot, candidate,
                task.request.skillPolicyRef || task.alaSessionId, id, task.request.cwd);
        } catch { continue; }
        if (!compatible) continue;
        if (!allowed() || manager.deletedRobots.has(candidate.id) || manager.manualControl.has(candidate.id)) return false;
        const { runtimeTaskId, alaSessionId, resumeSession, skillSelection, skillPolicyRef, ...request } = task.request;
        const started = manager.startTask(candidate, task.type, { ...request, runtimeTaskId: id, alaSessionId: id,
            skillPolicyRef: id, ...(agent ? { ca: agent } : {}),
            availabilityAttemptedRobots: tried, replacesTaskId: task.taskId,
            task: `${task.request.failoverOriginalPrompt || task.request.task}\n\n${FAILOVER_INSTRUCTION}`,
            failoverOriginalPrompt: task.request.failoverOriginalPrompt || task.request.task });
        task.replacement = { taskId: started.taskId, robotId: candidate.id, robotName: candidate.name };
        const notice = `\nCoding agent unavailable (${task.availabilityFailure.category}); retrying on ${candidate.name} (${started.taskId}).\n`;
        task.logTail = `${task.logTail}${notice}`.slice(-1024 * 1024);
        task.logSeq = (task.logSeq || 0) + 1;
        manager._emitTaskEvent?.({ kind: 'progress', robotId: robot.id, taskId: task.taskId, chunk: notice });
        await manager._saveTask(task);
        return true;
    }
    return false;
}
