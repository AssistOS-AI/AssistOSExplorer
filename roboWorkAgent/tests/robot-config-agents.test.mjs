import test from 'node:test';
import assert from 'node:assert/strict';
import { RobotManager } from '../server/robot-manager.mjs';
import { CODING_AGENT_NAMES } from '../server/coding-agents.mjs';

test('robot configuration discovers every supported agent without rewriting the saved default', async () => {
    const record = { id: 'default-123abc', codingAgents: ['opencode'] };
    const prepared = [], operations = [];
    const manager = new RobotManager({
        toolCache: { root: '/tools', prepareCodingAgents: async names => {
            prepared.push([...names]);
            return Object.fromEntries(names.map(name => [name, { binPath: `/tools/${name}/bin` }]));
        } },
        homeOperation: async (id, operation, input) => {
            operations.push({ id, operation, input });
            return { codingAgent: 'opencode', models: {} };
        },
    });
    manager.require = async id => { assert.equal(id, record.id); return record; };
    manager.write = async () => assert.fail('reading configuration must not change the robot');
    assert.deepEqual(await manager.config({ robotId: record.id }), { codingAgent: 'opencode', models: {} });
    assert.deepEqual(prepared, [CODING_AGENT_NAMES]);
    assert.equal(operations.length, 1);
    assert.equal(operations[0].operation, 'config');
    assert.equal(operations[0].input.runtimeEnv.VIBE_BIN, '/tools/vibe/bin/vibe');
    assert.deepEqual(record.codingAgents, ['opencode']);
});
