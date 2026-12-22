import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiOpinion } from '../lib/aiOpinion.mjs';
import { createAchillesAdapters } from '../lib/robotOpinion.mjs';

function harness(responses) {
    const calls = [];
    let closed = 0;
    const adapters = createAchillesAdapters({
        env: { PLOINKY_AGENT_LIB_DIR: '/runtime' },
        importLib: async specifier => {
            if (specifier === 'achillesAgentLib/LLMAgents') return {
                LLMAgent: class {
                    constructor({ invokerStrategy }) { this.invoke = invokerStrategy; }
                    complete(request) { return this.invoke(request); }
                },
            };
            assert.equal(specifier, '/runtime/client/AgentMcpClient.mjs');
            return { createAgentClient: async name => {
                assert.equal(name, 'roboTeamAgent');
                return {
                    callTool: async (tool, args, options) => {
                        calls.push({ tool, args, options });
                        return responses[tool];
                    },
                    close: async () => { closed++; },
                };
            } };
        },
    });
    return { adapters, calls, closed: () => closed };
}

test('catalog requires security opinion feature and projects valid robots', async () => {
    const h = harness({ robot_list: { features: ['securityOpinion'], robots: [
        { id: 'robot-123', name: 'Ada', secret: 'private' }, { id: '../bad', name: 'bad' },
    ] } });
    assert.deepEqual(await h.adapters.loadRobots(), [{ id: 'robot-123', name: 'Ada', codingAgents: ['claude', 'pi'] }]);
    assert.deepEqual(h.calls[0].args, {});
    assert.equal(h.closed(), 1);
    const missing = harness({ robot_list: { features: [], robots: [] } });
    await assert.rejects(missing.adapters.loadRobots(), /unavailable/);
    assert.equal(missing.closed(), 1);
});

test('model catalog selects exact robot and agent and filters duplicate and invalid models', async () => {
    const h = harness({ robot_models_list: { agent: 'claude', models: [
        { id: 'sonnet', label: 'Sonnet', secret: 'private' }, 'sonnet', 'auto', 'soul-gateway/model', null, 'opus',
    ] } });
    assert.deepEqual(await h.adapters.loadModels({ robotId: 'robot-123', codingAgent: 'claude' }), [
        { id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'opus' },
    ]);
    assert.deepEqual(h.calls[0].args, { robotId: 'robot-123', agent: 'claude' });
    const wrong = harness({ robot_models_list: { agent: 'pi', models: [] } });
    await assert.rejects(wrong.adapters.loadModels({ robotId: 'robot-123', codingAgent: 'claude' }), /unavailable/);
});

test('opinion custom invoker forwards only selected target and prompt', async () => {
    const h = harness({ robot_security_opinion: { outputText: 'answer' } });
    const deadline = Date.now() + 5000;
    const result = await h.adapters.callModel({ robotId: 'robot-123', codingAgent: 'claude', model: 'sonnet', prompt: 'masked [redacted]', signal: new AbortController().signal, deadline });
    assert.equal(result, 'answer');
    assert.deepEqual(h.calls[0].args, { robotId: 'robot-123', agent: 'claude', model: 'sonnet', prompt: 'masked [redacted]', deadline });
    assert.equal(h.calls[0].tool, 'robot_security_opinion');
    assert.ok(h.calls[0].options.timeoutMs > 0);
    assert.equal(h.closed(), 1);
});

test('a robot whose login must be renewed answers with its own reason, through the opinion call', async () => {
    const h = harness({ robot_security_opinion: { isError: true, error: { code: 'CODING_AGENT_NOT_LOGGED_IN' } } });
    const used = [];
    const ai = createAiOpinion({ ...h.adapters, budgetStore: { tryReserve: (day) => { used.push(['reserve', day]); return true; }, release: (day) => { used.push(['release', day]); } }, now: () => Date.parse('2026-12-22T10:00:00Z') });
    const finding = { id: '1', rule: 'R4', severity: 'medium', status: 'open', program: {} };
    const opinion = await ai.opine(finding, { robotId: 'robot-123', codingAgent: 'claude', model: 'sonnet' });
    assert.deepEqual(opinion, { unavailable: 'login-required' });
    assert.deepEqual(used, [['reserve', '2026-12-22'], ['release', '2026-12-22']]);
    const stored = ai.applyOpinion(finding, opinion, { at: 5 });
    assert.deepEqual([stored.severity, stored.ai.status, stored.ai.reason], ['medium', 'unavailable', 'login-required']);
    assert.match(stored.ai.message, /login of the robot must be renewed\. Open the robot once or sign in/);
    // Any other failure keeps its call counted: the model may have been asked.
    used.length = 0;
    const broken = createAiOpinion({ ...harness({ robot_security_opinion: { isError: true } }).adapters, budgetStore: { tryReserve: () => true, release: () => used.push('release') } });
    assert.deepEqual(await broken.opine(finding, { robotId: 'robot-123', codingAgent: 'claude', model: 'sonnet' }), { unavailable: 'error' });
    assert.deepEqual(used, []);
});

test('adapter closes client on errors and refuses expired requests after import', async () => {
    const failed = harness({ robot_list: { isError: true, error: { code: 'CODING_AGENT_NOT_LOGGED_IN' } } });
    await assert.rejects(failed.adapters.loadRobots(), { code: 'login-required' });
    assert.equal(failed.closed(), 1);
    const h = harness({ robot_security_opinion: { outputText: 'late' } });
    await assert.rejects(h.adapters.callModel({ robotId: 'robot-123', codingAgent: 'claude', model: 'sonnet', prompt: 'x', signal: new AbortController().signal, deadline: Date.now() - 1 }), /expired/);
    assert.equal(h.calls.length, 0);
    assert.equal(h.closed(), 1);
});
