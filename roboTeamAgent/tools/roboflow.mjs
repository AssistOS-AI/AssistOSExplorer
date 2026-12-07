import process from 'node:process';
import fs from 'node:fs';

const TASK_POLL_INTERVAL_MS = Math.max(50, Math.min(5000, Number(process.env.ROBOTEAM_TASK_POLL_INTERVAL_MS) || 500));
const FLOW_TERMINAL = new Set(['completed', 'failed', 'paused', 'terminated']);
const lifetime = new AbortController();
process.once('SIGTERM', () => lifetime.abort());
const FLOW_ID = /^flow_[0-9a-f]{24}$/;
const MONITOR_BASE = String(process.env.ROBOTEAM_MONITOR_BASE || '/base-agent-additional-server/roboTeamAgent/3001/flows');

function monitorUrl(flowId) {
    return `${MONITOR_BASE}?flowId=${encodeURIComponent(flowId)}`;
}

async function readPayload() {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    return JSON.parse(raw || '{}');
}

function invocationUser(payload) {
    const grant = payload?.metadata?.invocation;
    const delegated = grant?.usr || grant?.user;
    const actor = grant?.actor?.kind === 'user' ? grant.actor : null;
    const user = payload?.metadata?.user || delegated || actor;
    return {
        id: String(user?.id || user?.sub || '').replace(/^user:/i, '').trim(),
        roles: Array.isArray(user?.roles) ? user.roles.map(String) : [],
    };
}

// The relay's call: the verified grant names RoboTeam itself acting for itself, with no delegated or forwarded user.
// Another deployed agent can reach this internal tool but cannot name an owner.
function roboTeamOwnBehalf(payload) {
    const expected = 'agent:AchillesIDE/roboTeamAgent';
    const grant = payload?.metadata?.invocation;
    return Boolean(grant) && grant.sub === expected && grant.actor?.kind === 'agent' && grant.actor.id === expected
        && !grant.usr && !grant.user && !grant.delegation && !payload.metadata.user;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(pathname, { method = 'GET', body, user = {}, agentPrincipal, timeoutMs = 29000, ignoreCancellation = false } = {}) {
    const port = Number(process.env.ROBOTEAM_SERVICE_PORT || 3001);
    const token = String(process.env.ROBOTEAM_INTERNAL_TOKEN || '');
    if (!token) throw new Error('RoboTeam internal token is unavailable');
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: {
            'content-type': 'application/json',
            'x-roboteam-internal-token': token,
            ...(agentPrincipal ? { 'x-roboteam-agent-principal': agentPrincipal } : {}),
            ...(user.id ? { 'x-roboteam-user-id': user.id } : {}),
            ...(user.roles?.length ? { 'x-roboteam-user-roles': JSON.stringify(user.roles) } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ignoreCancellation ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const result = await response.json().catch(() => ({ ok: false, error: 'invalid service response' }));
    if (!response.ok) throw new Error(result.error || `RoboTeam request failed with ${response.status}`);
    return result;
}

async function startFlowUntilTerminal({ body, user }) {
    const started = await request('/api/roboflow/flows', { method: 'POST', body, user, ignoreCancellation: true });
    const flowId = String(started.flow?.id || '');
    if (!FLOW_ID.test(flowId)) throw new Error('RoboFlow did not return a task flow id');
    const link = monitorUrl(flowId);
    process.stderr.write(`@@PLOINKY_TASK_CONTROL@@${JSON.stringify({ details: { url: link, label: 'Open workflow page', logsLabel: 'View workflow logs' } })}\n`);
    process.stderr.write(`RoboFlow task flow ${flowId} started.\n`);

    let terminating = false;
    const cancelFlow = () => {
        if (terminating) return;
        terminating = true;
        // The workflow belongs to the resident service. Losing its MCP waiter
        // during a container lifecycle operation must not become a user pause.
        if (process.env.ROBOTEAM_LIFECYCLE_FILE) {
            try {
                if (fs.readFileSync(process.env.ROBOTEAM_LIFECYCLE_FILE, 'utf8').trim() === 'stopping') process.exit(143);
            } catch { /* An ordinary tool cancellation still pauses its workflow. */ }
        }
        void request(`/api/roboflow/flows/${flowId}/pause`, { method: 'POST', user, ignoreCancellation: true })
            .catch((error) => process.stderr.write(`Could not pause RoboFlow flow: ${error?.message || error}\n`))
            .finally(() => process.exit(143));
    };
    process.once('SIGTERM', cancelFlow);
    if (lifetime.signal.aborted) cancelFlow();

    let previousStatus = '';
    while (!terminating) {
        const { flow } = await request(`/api/roboflow/flows/${flowId}?logs=none`, { user });
        if (flow.status !== previousStatus) {
            process.stderr.write(`RoboFlow task flow status: ${flow.status}.\n`);
            previousStatus = flow.status;
        }
        const recovering = !flow.pauseRequested && flow.humanInput?.status !== 'pending'
            && flow.instances?.some(phase => phase.state === 'paused' && phase.systemRecovery);
        if (FLOW_TERMINAL.has(flow.status) && !recovering) {
            if (flow.status === 'failed') {
                throw new Error(String(flow.error || '').trim() || `RoboFlow task flow ended ${flow.status}`);
            }
            return { outputText: String(flow.result || '').trim() || (['paused', 'terminated'].includes(flow.status) ? `Workflow ${flow.status}.` : ''),
                flowId, status: flow.status, taskStatus: ['paused', 'terminated'].includes(flow.status) ? 'cancelled' : 'completed' };
        }
        await sleep(TASK_POLL_INTERVAL_MS);
    }
    throw new Error('RoboFlow task flow was cancelled');
}

const expectedToolNames = {
    'upsert-schedule': 'roboflow_upsert_schedule',
    'get-schedule': 'roboflow_get_schedule',
    'set-schedule-enabled': 'roboflow_set_schedule_enabled',
    'delete-schedule': 'roboflow_delete_schedule',
    'run-schedule': 'roboflow_run_schedule',
    'list-workflows': 'roboflow_list_workflows',
    'create-workflow': 'roboflow_create_workflow',
    'update-workflow': 'roboflow_update_workflow',
    'delete-workflow': 'roboflow_delete_workflow',
    'start-flow': 'roboflow_start_flow',
    'flow-state': 'roboflow_flow_state',
    'generate-workflow': 'roboflow_generate_workflow',
    'pause-flow': 'roboflow_pause_flow',
};

async function main() {
    const operation = process.argv[2] || '';
    const payload = await readPayload();
    const invokedToolName = String(payload.tool || payload.toolName || payload.name || '').trim();
    if (invokedToolName && invokedToolName !== expectedToolNames[operation]) throw new Error('MCP tool identity does not match the requested operation');
    const input = payload.input || payload.arguments || {};
    const user = invocationUser(payload);

    if (['upsert-schedule', 'get-schedule', 'set-schedule-enabled', 'delete-schedule', 'run-schedule'].includes(operation)) {
        const grant = payload.metadata?.invocation;
        if (!/^agent:[^/]+\/[^/]+$/.test(grant?.sub || '') || grant?.actor?.kind !== 'agent' || grant.actor.id !== grant.sub
            || grant.usr || grant.user || grant.delegation || payload.metadata?.user || user.id) throw new Error('Agent-owned schedules require an agent acting on its own behalf');
        return output(await request('/api/roboflow/agent-schedules', {
            method: 'POST', body: { ...input, operation }, agentPrincipal: grant.sub,
        }));
    }
    if (operation === 'list-workflows') return output(await request('/api/roboflow/workflows', { user }));
    if (operation === 'create-workflow') return output(await request('/api/roboflow/workflows', { method: 'POST', body: input, user }));
    if (operation === 'update-workflow') return output(await request(`/api/roboflow/workflows/${encodeURIComponent(String(input.workflowId || ''))}`, { method: 'PUT', body: input, user }));
    if (operation === 'delete-workflow') return output(await request(`/api/roboflow/workflows/${encodeURIComponent(String(input.workflowId || ''))}`, { method: 'DELETE', user }));
    if (operation === 'start-flow') {
        const result = await startFlowUntilTerminal({ body: { workflowTypeId: input.workflowTypeId, objective: input.objective, folder: input.folder, executionType: input.executionType, restrictToRobot: input.restrictToRobot,
            // Only the relay (RoboTeam acting for itself) names the run's owner; a user's own call cannot.
            ...(roboTeamOwnBehalf(payload) && !user.id && typeof input.ownerPrincipal === 'string' ? { ownerPrincipal: input.ownerPrincipal } : {}) }, user });
        return output(result);
    }
    if (operation === 'flow-state') {
        if (!FLOW_ID.test(String(input.flowId || ''))) throw new Error('invalid task flow id');
        return output(await request(`/api/roboflow/flows/${input.flowId}?logs=none`, { user }));
    }
    if (operation === 'generate-workflow') {
        return output(await request('/api/roboflow/generate', { method: 'POST', body: input, user, timeoutMs: 3600000 }));
    }
    if (operation === 'pause-flow') {
        if (!FLOW_ID.test(String(input.flowId || ''))) throw new Error('invalid task flow id');
        return output(await request(`/api/roboflow/flows/${input.flowId}/pause`, { method: 'POST', user }));
    }
    throw new Error(`unsupported RoboFlow operation: ${operation}`);
}

function output(result) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
});
