import crypto from 'node:crypto';

// Persist the allowance on the phase visit, including across native continuations and restarts.
export async function retryWorkflowResponse(service, flow, instance, error) {
    if (error.code !== 'WORKFLOW_RESPONSE_INVALID' || instance.responseRetry || flow.pauseRequested
        || flow.status !== 'running' || flow.humanInput?.status === 'pending' || service.closed) return false;
    const robot = await service.robotStore.get(instance.robotId);
    if (!robot) return false;
    const prompt = [
        'Your last final response could not be parsed for this workflow phase. This is the only automatic response correction attempt for this phase.',
        `Parser error: ${error.message}`,
        'Use the work and results already completed. Correct only the final response; do not repeat tools, publication or other completed actions.',
        'Return the complete corrected technical payload as Markdown fields, with each # fieldName heading on its own line followed by its value. Put it outside the human-report markers.',
        'Include # nextNodePrompt. If routing is required, provide one valid # nextEdgeId from the graph. For child delegation, include # afterWorkflowsEdgeId and the required # workflow records with # prompt.',
        'Give scalar fields one value. Remove conflicting duplicates. Fence prose that quotes reserved field headings and close every code fence.',
    ].join('\n\n');
    const runtimeTaskId = crypto.randomUUID();
    await service.store.update(flow.id, current => {
        const visit = current.instances.find(item => item.id === instance.id);
        visit.responseRetry = { runtimeTaskId: instance.runtimeTaskId, error: error.message, attemptedAt: new Date().toISOString() };
        visit.runtimeTaskId = runtimeTaskId; visit.state = 'running'; visit.error = null; visit.endedAt = null;
    });
    service.bindings.set(runtimeTaskId, { flowId: flow.id, instanceId: instance.id });
    try {
        await service.store.writeOutput(flow.id, instance.id, `\nAutomatic response correction (1/1): ${error.message}\n`);
        await service.runtimeManager.resumeTask(robot, instance.runtimeTaskId, prompt, { runtimeTaskId, workflowInstanceId: instance.id });
    } catch (failure) {
        service.bindings.delete(runtimeTaskId);
        // The new task never took over the original phase's workstation.
        service._releaseWorkstation(instance);
        throw new Error(`${error.message}; response correction could not start: ${failure.message}`);
    }
    return true;
}
