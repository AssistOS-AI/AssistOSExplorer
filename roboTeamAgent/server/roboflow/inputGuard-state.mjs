// Workflow authors can only start task and edge IDs with a letter or digit.
// Keep the managed phase outside that namespace, including for saved workflows.
export const inputGuardNodeId = '_roboflow-input-guard';
export const inputGuardEdgeId = inputGuardNodeId + '-pass';
const formerNames = ['securityFirewall', 'watchdog'];
const formerNodes = new Map([['roboflow-security-firewall', 'securityFirewall'], ['roboflow-watchdog', 'watchdog']]);

export function workflowIntakeProvider(graph) {
    for (const key of ['inputGuardInput', 'securityFirewallInput', 'watchdogInput']) {
        if (Object.hasOwn(graph, key)) return graph[key];
    }
}

function renameProperty(record, previous, current) {
    if (!Object.hasOwn(record, previous)) return;
    if (!Object.hasOwn(record, current)) record[current] = record[previous];
    delete record[previous];
}

function restoreFields(record, fields) {
    for (const prefix of formerNames) {
        for (const key of fields) renameProperty(record, prefix + key, 'inputGuard' + key);
    }
}

// Normalize private fields before constructing public views. Keep instance IDs
// stable so pending decisions, logs and continuations still refer to the same step.
export function restoreInputGuardRun(run) {
    restoreFields(run, ['Input', 'Enabled', 'Review', 'ReviewRanges', 'IntakeReviewItems']);
    const graph = run.graph;
    restoreFields(graph, ['Input']);
    const previous = graph.entryTaskId;
    const kind = formerNodes.get(previous);
    if (!kind) return run;
    const phase = graph.tasks.find(task => task.id === previous && task.kind === kind);
    if (!phase) return run;

    graph.entryTaskId = inputGuardNodeId;
    Object.assign(phase, { id: inputGuardNodeId, kind: 'inputGuard', name: 'Input Guard' });
    for (const edge of graph.edges) {
        if (edge.sourceTaskId !== previous) continue;
        edge.sourceTaskId = inputGuardNodeId;
        if (edge.id === previous + '-pass') edge.id = inputGuardEdgeId;
    }
    if (graph.layout) renameProperty(graph.layout, previous, inputGuardNodeId);
    for (const instance of run.instances) {
        if (instance.taskId !== previous) continue;
        instance.taskId = inputGuardNodeId;
        restoreFields(instance, ['Deferred', 'AwaitingReview', 'Rejected']);
    }
    return run;
}
