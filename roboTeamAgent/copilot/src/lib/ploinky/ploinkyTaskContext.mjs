import { relative as relativePath } from 'node:path';
import { loadAgentClient } from '../../../../server/run-client.mjs';
import { createSanitizer } from '../skillRuntimePolicy.mjs';
import { runWithSkillRuntimeOrigin } from '../skills/skillTaskOrigin.mjs';

const name = value => typeof value === 'string' && value.length > 0;
const refused = () => Object.assign(new Error('Task callback is not permitted'), { statusCode: 403 });

// Robot-triggered restart and reinstall (the /agent-lifecycle callback). The robot names an agent, an alias and an
// operation id; the relay sets the working folder, the conversation id and the actor itself.
const LIFECYCLE_ACTIONS = Object.freeze({ restart: 'restart_agent', reinstall: 'reinstall_agent' });
const LIFECYCLE_KEYS = Object.freeze({ list: ['op'], restart: ['op', 'agent', 'alias'], reinstall: ['op', 'agent', 'alias'], status: ['op', 'operation'] });
const AGENT_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const AGENT_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const OPERATION_ID = /^[a-f0-9-]{36}$/u;
// A robot may never restart the agent that relays its run or the one that executes it: the answer would never arrive.
const PROTECTED_AGENTS = Object.freeze(['roboteamagent', 'roboworkagent']);
const PROBE_TIMEOUT_MS = 15000;

const lifecycleFailure = (error, message, extra = {}) => ({ ok: false, error, ...(message ? { message } : {}), ...extra });
const unavailable = () => lifecycleFailure('agent_lifecycle_unavailable', 'Agent restart is not available for this execution.');
const requestFailed = () => lifecycleFailure('agent_lifecycle_request_failed',
    'The request to the Router failed before an answer arrived. Run list to see the agent\'s state.');
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value);
const shortText = (value, limit = 2000) => (typeof value === 'string' && value ? value.slice(0, limit) : undefined);

// One error shape for start, status and the listing: code moved to `error`, with message, cause and recoveryRequired.
function errorShape(source, fallback) {
    const code = shortText(source?.code, 200) || shortText(source?.error, 200) || fallback;
    const cause = typeof source?.cause === 'string' ? shortText(source.cause) : (plainObject(source?.cause) ? source.cause : undefined);
    return lifecycleFailure(code, shortText(source?.message), { ...(cause !== undefined ? { cause } : {}),
        ...(source?.recoveryRequired === true ? { recoveryRequired: true } : {}) });
}

// The Router's answer to start or status when it is not a success: its own error body, or a generic failure naming the status.
function httpFailure(reply) {
    if (plainObject(reply.body) && typeof reply.body.error === 'string') return errorShape(reply.body, 'agent_lifecycle_failed');
    return lifecycleFailure('agent_lifecycle_failed', `The Router answered HTTP ${reply.status} without a usable body.`);
}

// Asks the Router once whether the agent lifecycle is available for this working folder. Any anomaly (no client, a throw,
// a non-200 status, an answer without lifecycleScope, no answer in time) means false and one diagnostic; an answer that
// says "not available" is a normal answer and gives false without one.
export async function probeAgentLifecycle({ client, workingFolder, onDiagnostic, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
    const diagnose = async message => { try { await onDiagnostic?.(message); } catch { /* A diagnostic never stops a turn. */ } return false; };
    if (!client || typeof client.scope !== 'function') return await diagnose('Agent lifecycle client is unavailable; restart-agent is omitted');
    let timer;
    try {
        const reply = await Promise.race([client.scope({ workingFolder }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); timer.unref?.(); })]);
        if (reply?.status !== 200 || !plainObject(reply.body?.lifecycleScope)) {
            return await diagnose(`Agent lifecycle scope is unavailable (status ${reply?.status ?? 'none'}); restart-agent is omitted`);
        }
        return reply.body.lifecycleScope.available === true;
    } catch { return await diagnose('Agent lifecycle scope could not be read; restart-agent is omitted'); }
    finally { clearTimeout(timer); }
}

// These controller-only operations must never be reached via a skill, even through an agent alias.
const reserved = new Set(['document_run', 'scriptahub_document_operation', 'workflow_intake_admit', 'securityfirewall_inspect_input']);
const reservedTool = tool => reserved.has(tool.trim().toLowerCase());
export async function createPloinkyTaskContext({ context, robotId = null, robotName = null, workspaceRoot = null, lifecycleClient = null,
    env = process.env, onTask, createClient = null }) {
    const sanitize = createSanitizer(context, env);
    const clients = new Map();
    const clientFor = async agent => {
        if (!clients.has(agent)) clients.set(agent, await (createClient || await loadAgentClient())(agent));
        return clients.get(agent);
    };
    const launched = new Map();
    // The robot's words are checked against a per-operation allow-list; the working folder, conversation and actor are the run's own.
    async function lifecycle(body) {
        const keys = typeof body.op === 'string' && Object.hasOwn(LIFECYCLE_KEYS, body.op) ? LIFECYCLE_KEYS[body.op] : null;
        if (!keys || Object.keys(body).some(key => !keys.includes(key))) throw refused();
        const action = LIFECYCLE_ACTIONS[body.op];
        if (action) {
            if (typeof body.agent !== 'string' || body.agent.length > 256 || !AGENT_REF.test(body.agent)) throw refused();
            if (body.agent.split('/').some(part => part === '.' || part === '..')) throw refused();
            if (body.alias !== undefined && (typeof body.alias !== 'string' || body.alias.length > 128
                || (body.alias !== '' && !AGENT_ALIAS.test(body.alias)))) throw refused();
            if (!robotId) throw refused();
        }
        if (body.op === 'status' && (typeof body.operation !== 'string' || !OPERATION_ID.test(body.operation))) throw refused();
        // Every operation has its own branch below; nothing that matched no branch may reach the client.
        if (body.op !== 'list' && body.op !== 'status' && !action) throw refused();
        if (action && PROTECTED_AGENTS.includes(body.agent.split('/')[1].toLowerCase())) {
            return lifecycleFailure('agent_lifecycle_refused', 'This agent cannot be restarted from a robot run.');
        }
        const session = context.sessionId;
        if (!lifecycleClient || typeof workspaceRoot !== 'string' || typeof context.workingDir !== 'string'
            || (body.op !== 'list' && !name(session))) return unavailable();
        const workingFolder = relativePath(workspaceRoot, context.workingDir);
        try {
            if (body.op === 'list') {
                const reply = await lifecycleClient.scope({ workingFolder });
                const scope = reply?.body?.lifecycleScope;
                if (reply?.status === 200 && plainObject(scope)) {
                    return { ok: true, available: scope.available === true, ...(shortText(scope.reason, 100) ? { reason: shortText(scope.reason, 100) } : {}),
                        agents: Array.isArray(scope.agents) ? scope.agents : [] };
                }
                return reply && plainObject(reply.body) && typeof reply.body.error === 'string' ? errorShape(reply.body, 'agent_lifecycle_failed') : unavailable();
            }
            if (action) {
                const label = [...(typeof robotName === 'string' && robotName.trim() ? robotName : robotId).replace(/\p{C}/gu, '')].slice(0, 64).join('');
                const reply = await lifecycleClient.start({ action, agentRef: body.agent, alias: body.alias ?? '', workingFolder, session,
                    actor: { id: robotId, label } });
                const operation = reply?.body?.operation;
                if (reply && reply.status >= 200 && reply.status < 300 && plainObject(reply.body) && reply.body.ok !== false) {
                    if (typeof operation?.id !== 'string' || !OPERATION_ID.test(operation.id)) return unavailable();
                    return { ok: true, operation: { id: operation.id, action: body.op, agent: body.agent, alias: body.alias ?? '', state: 'pending' } };
                }
                return reply ? httpFailure(reply) : requestFailed();
            }
            const reply = await lifecycleClient.read({ operation: body.operation, session });
            if (!reply) return requestFailed();
            if (reply.status === 404) return lifecycleFailure('operation_expired', 'The result of this operation is no longer kept.');
            const operation = reply.body?.operation;
            if (reply.status !== 200 || !plainObject(reply.body) || reply.body.ok === false || !plainObject(operation)) return httpFailure(reply);
            if (operation.state === 'failed') return errorShape(operation.error, 'agent_lifecycle_failed');
            if (operation.state !== 'pending' && operation.state !== 'succeeded') {
                return lifecycleFailure('agent_lifecycle_failed', 'The operation reported an unexpected state.');
            }
            const shownAction = shortText(reply.body.action || operation.action, 64)?.replace(/_agent$/u, '');
            return { ok: true, state: operation.state, ...(shownAction ? { action: shownAction } : {}),
                ...(shortText(operation.agentRef, 256) ? { agent: shortText(operation.agentRef, 256) } : {}),
                ...(typeof operation.alias === 'string' ? { alias: operation.alias } : {}) };
        } catch { return requestFailed(); }
    }
    return {
        context: sanitize({ version: 3, workingDir: context.workingDir,
            resources: context.resources || [], paths: context.paths || [], origin: context.origin || {} }),
        async dispatch({ path, body }) {
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw refused();
            if (path === '/agent-call') {
                if (!name(body.agent) || !name(body.tool) || reservedTool(body.tool)) throw refused();
                const given = body.payload ?? {};
                if (!given || typeof given !== 'object' || Array.isArray(given)) throw refused();
                // The relay sets these itself and replaces whatever a robot sends: the run's own working folder, and the calling
                // robot as the only one a workflow it starts may use and, from the server-side context only, the run's owner.
                if (body.tool === 'roboflow_start_flow' && !robotId) throw refused();
                const forced = { roboflow_start_flow: { folder: context.workingDir, restrictToRobot: robotId,
                    ownerPrincipal: typeof context.ownerPrincipal === 'string' && /^user:.+/u.test(context.ownerPrincipal) ? context.ownerPrincipal : null }, start_research: { workingDir: context.workingDir } }[body.tool];
                const payload = forced ? { ...given, ...forced } : given;
                const result = await runWithSkillRuntimeOrigin(context, async () =>
                    (await clientFor(body.agent)).callToolWithoutWait(body.tool, payload));
                const taskId = result?.metadata?.taskId || result?.result?.metadata?.taskId;
                if (taskId) {
                    const task = { agentName: body.agent, taskId, toolName: body.tool,
                        arguments: payload, metadata: result.metadata || {} };
                    launched.set(task.taskId, task);
                    await onTask?.(sanitize(task));
                }
                return result;
            }
            if (path === '/agent-lifecycle') return lifecycle(body);
            if (path === '/ensure-agent') {
                if (!name(body.ref)) throw refused();
                return (await clientFor(body.ref.split('/').at(-1))).ensureAgentRunning(body.ref);
            }
            if (path === '/task-status') {
                if (!name(body.agent) || typeof body.taskId !== 'string'
                    || launched.get(body.taskId)?.agentName !== body.agent) throw refused();
                return (await clientFor(body.agent)).getTaskStatus(body.taskId);
            }
            if (path === '/task-started') {
                const task = body.task;
                if (!task || !name(task.agentName) || !name(task.toolName) || typeof task.taskId !== 'string') throw refused();
                const tracked = launched.get(task.taskId);
                if (!tracked || tracked.agentName !== task.agentName || tracked.toolName !== task.toolName) throw refused();
                const status = await (await clientFor(task.agentName)).getTaskStatus(task.taskId);
                if (!status || status.status === 'not_found' || status.isError || status.ok === false) throw refused();
                await onTask?.(sanitize({ ...tracked, metadata: { ...tracked.metadata, ...(task.metadata?.liveSession && { liveSession: task.metadata.liveSession }) } }));
                return { ok: true };
            }
            throw refused();
        },
        async close() {},
    };
}
