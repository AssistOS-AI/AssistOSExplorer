import { OPINION_AGENTS, validModel, validRobotId } from './aiTarget.mjs';

const catalogTimeout = 12_000;

// Ploinky supplies this client. Calls originate in the core under the monitor's identity, never a forwarded user.
export function createAchillesAdapters({ env = process.env, importLib = specifier => import(specifier) } = {}) {
    async function call(tool, args, { signal, deadline = Date.now() + catalogTimeout } = {}) {
        const root = env.PLOINKY_AGENT_LIB_DIR || env.PLOINKY_AGENT_RUNTIME_ROOT || '/Agent';
        const { createAgentClient } = await importLib(`${root}/client/AgentMcpClient.mjs`);
        const client = await createAgentClient('roboTeamAgent');
        try {
            signal?.throwIfAborted();
            const timeoutMs = deadline - Date.now();
            if (timeoutMs <= 0) throw new Error('Robot request expired.');
            const result = await client.callTool(tool, args, { timeoutMs });
            if (!result || result.isError || result.ok === false || result.error) {
                const code = result?.error?.code === 'CODING_AGENT_NOT_LOGGED_IN' ? 'login-required' : 'error';
                throw Object.assign(new Error('RoboTeam request failed.'), { code });
            }
            return result;
        } finally {
            await client.close();
        }
    }

    async function loadRobots() {
        const result = await call('robot_list', {});
        if (!Array.isArray(result.features) || !result.features.includes('securityOpinion') || !Array.isArray(result.robots)) {
            throw new Error('Robot opinions unavailable.');
        }
        // RoboTeam allows explicit backend selection independently of the robot's saved defaults.
        return result.robots.filter(robot => validRobotId(robot?.id)).map(({ id, name }) => ({
            id, name: typeof name === 'string' && name.trim() ? name.slice(0, 80) : id, codingAgents: OPINION_AGENTS,
        }));
    }

    async function loadModels({ robotId, codingAgent }) {
        const result = await call('robot_models_list', { robotId, agent: codingAgent });
        if (result.agent !== codingAgent || !Array.isArray(result.models)) throw new Error('Robot model list unavailable.');
        const models = new Map();
        for (const entry of result.models) {
            const id = typeof entry === 'string' ? entry : entry?.id;
            if (!validModel(codingAgent, id) || models.has(id)) continue;
            const label = typeof entry?.label === 'string' && entry.label.trim() ? entry.label.slice(0, 264) : id;
            models.set(id, { id, label });
        }
        return [...models.values()];
    }

    async function callModel({ robotId, codingAgent, model, prompt, signal, deadline }) {
        const { LLMAgent } = await importLib('achillesAgentLib/LLMAgents');
        signal.throwIfAborted();
        // Keep the selected route local to this one request, including when a manual and an automatic opinion overlap.
        const agent = new LLMAgent({
            name: 'SecurityMonitorAI',
            invokerStrategy: async request => {
                const result = await call('robot_security_opinion', {
                    robotId, agent: codingAgent, model: request.model, prompt: request.prompt, deadline,
                }, { signal, deadline });
                if (typeof result.outputText !== 'string') throw new Error('Missing robot answer.');
                return result.outputText;
            },
        });
        return agent.complete({ prompt, model, signal, context: { intent: 'security-monitor-opinion' } });
    }

    return { loadRobots, loadModels, callModel };
}
