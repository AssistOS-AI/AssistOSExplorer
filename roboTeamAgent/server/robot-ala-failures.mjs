import { availabilityFailure } from './availability-failure.mjs';
import { createSanitizer } from '../copilot/src/lib/skillRuntimePolicy.mjs';

export function safeFailureMessage(value) {
    let message = createSanitizer({}, process.env)(String(value || 'Native coding agent unavailable.'));
    // Keep the terminal native diagnostic, not preceding assistant/tool progress.
    const native = message.lastIndexOf('ALA execution failed');
    if (native >= 0) message = message.slice(native);
    return message.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '')
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[redacted]@')
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/giu, 'Bearer [redacted]')
        .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]+)\b/gu, '[redacted]')
        .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/giu, '$1[redacted]')
        .trim().slice(0, 2048);
}

// The controller records only failures carrying verified native evidence.
export async function recordRobotAlaFailure(store, { robotId, taskId, failure, error, workflow = null,
    replacement = null, replacementStatus = 'pending', occurredAt = new Date().toISOString() }) {
    if (!availabilityFailure(failure) || !store?.executionHistory) return;
    try {
        store.executionHistory.record({ robotId, taskId, failure, error, workflow, replacement,
            replacementStatus, occurredAt, endedAt: occurredAt, state: 'failed' });
    } catch {
        console.error('[roboTeamAgent] Could not persist robot execution history.');
    }
}

export function recordWorkflowAlaFailure(service, flow, instance, event, outcome = {}) {
    return recordRobotAlaFailure(service.robotStore, { robotId: instance.robotId, taskId: event.taskId,
        failure: event.availabilityFailure, error: event.error,
        workflow: { id: flow.id, name: flow.workflowName, instanceId: instance.id,
            phaseName: flow.graph.tasks.find(node => node.id === instance.taskId)?.name || instance.taskId }, ...outcome });
}
