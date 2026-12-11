export const securityFirewallNodeId = 'roboflow-security-firewall';
export const securityFirewallEdgeId = 'roboflow-security-firewall-pass';
const previousNodeId = 'roboflow-watchdog';

export function workflowIntakeProvider(graph) {
    return Object.hasOwn(graph, 'securityFirewallInput') ? graph.securityFirewallInput : graph.watchdogInput;
}

function renameProperty(record, previous, current) {
    if (!Object.hasOwn(record, previous)) return;
    if (!Object.hasOwn(record, current)) record[current] = record[previous];
    delete record[previous];
}

// Run snapshots use the new names on their next write. Phase instances keep
// their existing IDs so pending decisions, logs and continuations stay valid.
export function restoreSecurityFirewallRun(run) {
    renameProperty(run, 'watchdogInput', 'securityFirewallInput');
    renameProperty(run, 'watchdogEnabled', 'securityFirewallEnabled');
    renameProperty(run, 'watchdogReview', 'securityFirewallReview');
    const graph = run.graph;
    renameProperty(graph, 'watchdogInput', 'securityFirewallInput');
    if (graph.entryTaskId !== previousNodeId) return run;

    graph.entryTaskId = securityFirewallNodeId;
    const phase = graph.tasks.find(task => task.id === previousNodeId);
    if (phase) Object.assign(phase, { id: securityFirewallNodeId, kind: 'securityFirewall', name: 'securityFirewall' });
    for (const edge of graph.edges) {
        if (edge.sourceTaskId !== previousNodeId) continue;
        edge.sourceTaskId = securityFirewallNodeId;
        if (edge.id === 'roboflow-watchdog-pass') edge.id = securityFirewallEdgeId;
    }
    if (graph.layout) renameProperty(graph.layout, previousNodeId, securityFirewallNodeId);
    for (const instance of run.instances) {
        if (instance.taskId === previousNodeId) instance.taskId = securityFirewallNodeId;
    }
    return run;
}
