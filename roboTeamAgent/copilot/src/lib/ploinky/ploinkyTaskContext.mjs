import { loadAgentClient } from '../../../../server/run-client.mjs';
import { applyAgentUpdate, validAgentUpdateOwner } from '../../../../server/agent-updates.mjs';
import { createSanitizer } from '../skillRuntimePolicy.mjs';
import { runWithSkillRuntimeOrigin } from '../skills/skillTaskOrigin.mjs';

const name = value => typeof value === 'string' && value.length > 0;
const refused = () => Object.assign(new Error('Task callback is not permitted'), { statusCode: 403 });
const updateTarget = value => typeof value === 'string' && /^[^/:\\\s\u0000-\u001f\u007f]+$/u.test(value)
    && Buffer.byteLength(value) <= 255 && value !== '.' && value !== '..';
const callbackId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

// Only noncredential context crosses into a robot. The controller relays any
// agent call a skill makes using its own verified MCP identity; the router authorizes it.
export async function createPloinkyTaskContext({ context, robotId = null, env = process.env, onTask, createClient = null,
    claimAgentUpdate, updateOwnerPrincipal = context.ownerPrincipal,
    updateAgent = (target, ownerPrincipal) => applyAgentUpdate(target, { env, ownerPrincipal }) }) {
    const sanitize = createSanitizer(context, env);
    const clients = new Map();
    const clientFor = async agent => {
        if (!clients.has(agent)) clients.set(agent, await (createClient || await loadAgentClient())(agent));
        return clients.get(agent);
    };
    const launched = new Map();
    return {
        context: sanitize({ version: 3, workingDir: context.workingDir,
            resources: context.resources || [], paths: context.paths || [], origin: context.origin || {} }),
        async dispatch({ id, path, body }) {
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw refused();
            if (path === '/update-agent') {
                if (!robotId || !validAgentUpdateOwner(updateOwnerPrincipal)
                    || !claimAgentUpdate || typeof id !== 'string' || !callbackId.test(id)
                    || !updateTarget(body.repo) || !updateTarget(body.agent)) throw refused();
                if (!await claimAgentUpdate(id)) return { ok: false, error: 'update_already_dispatched' };
                try { return sanitize(await updateAgent({ repo: body.repo, agent: body.agent }, updateOwnerPrincipal)); }
                catch { return { ok: false, error: 'agent_update_result_unavailable' }; }
            }
            if (path === '/agent-call') {
                if (!name(body.agent) || !name(body.tool)) throw refused();
                const given = body.payload ?? {};
                if (!given || typeof given !== 'object' || Array.isArray(given)) throw refused();
                // The relay sets these itself and replaces whatever a robot sends: the run's own working folder, and the calling
                // robot as the only one a workflow it starts may use and, from the server-side context only, the run's owner.
                if (body.tool === 'roboflow_start_flow' && !robotId) throw refused();
                const forced = { roboflow_start_flow: { folder: context.workingDir, restrictToRobot: robotId,
                    ownerPrincipal: typeof updateOwnerPrincipal === 'string' && /^user:.+/u.test(updateOwnerPrincipal) ? updateOwnerPrincipal : null }, start_research: { workingDir: context.workingDir } }[body.tool];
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
            if (path === '/ensure-agent') {
                if (!name(body.ref)) throw refused();
                return (await clientFor(body.ref.split('/').at(-1))).ensureAgentRunning(body.ref);
            }
            if (path === '/task-status') {
                if (!name(body.agent) || typeof body.taskId !== 'string') throw refused();
                return (await clientFor(body.agent)).getTaskStatus(body.taskId);
            }
            if (path === '/task-started') {
                const task = body.task;
                if (!task || !name(task.agentName) || !name(task.toolName) || typeof task.taskId !== 'string') throw refused();
                const status = await (await clientFor(task.agentName)).getTaskStatus(task.taskId);
                if (!status || status.status === 'not_found' || status.isError || status.ok === false) throw refused();
                await onTask?.(sanitize({ ...(launched.get(task.taskId) || task), metadata: task.metadata || {} }));
                return { ok: true };
            }
            throw refused();
        },
        async close() {},
    };
}
