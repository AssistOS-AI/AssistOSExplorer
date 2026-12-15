// Ploinky's AgentServer builds every tool's inputSchema when it starts (Agent/server/toolInputSchemaCache.mjs) and refuses the
// whole MCP handshake if one is not supported: a live deployment failed on `"type": ["string", "null"]`. This test builds each
// schema of mcp-config.json with Ploinky's own builder, read-only, and then parses the arguments the page really sends.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { settingsPatch } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { agentRoot } from './helpers.mjs';

// The Ploinky checkout beside this repository, or PLOINKY_ROOT (tests/helpers/sibling-roots.mjs). Its builder needs the
// checkout's node_modules; when it cannot be imported the test fails, never skips.
const CANDIDATES = [process.env.PLOINKY_ROOT || path.resolve(import.meta.dirname, '..', '..', '..', 'ploinky')];

async function loadBuilder() {
    const problems = [];
    for (const root of CANDIDATES) {
        const file = path.join(root, 'Agent', 'server', 'toolInputSchemaCache.mjs');
        if (!fs.existsSync(file)) { problems.push(`${file}: missing`); continue; }
        try {
            const module = await import(pathToFileURL(file).href);
            return { root, getConfiguredToolInputSchema: module.getConfiguredToolInputSchema };
        } catch (error) {
            problems.push(`${file}: ${error.message}`);
        }
    }
    throw new Error(`Ploinky's toolInputSchemaCache.mjs cannot be imported (set PLOINKY_ROOT to a checkout with its node_modules):\n${problems.join('\n')}`);
}

const config = JSON.parse(fs.readFileSync(path.join(agentRoot, 'mcp-config.json'), 'utf8'));
const builder = await loadBuilder();
const compiled = (tool) => builder.getConfiguredToolInputSchema(config, tool);

test('every tool of mcp-config.json has an inputSchema that Ploinky\'s AgentServer builds', () => {
    assert.equal(typeof builder.getConfiguredToolInputSchema, 'function', builder.root);
    const failures = [];
    for (const tool of config.tools) {
        try {
            const { configured, jsonSchema } = compiled(tool);
            assert.equal(configured, true, `${tool.name} declares its schema`);
            assert.ok(jsonSchema, `${tool.name} is a standard JSON schema`);
        } catch (error) {
            failures.push(`${tool.name}: ${error.message}`);
        }
    }
    assert.deepEqual(failures, []);
});

test('the builder can fail: a type list and a schema without a type are refused', () => {
    const probe = { tools: [
        { name: 'list', inputSchema: { type: 'object', properties: { a: { type: ['string', 'null'] } }, additionalProperties: false } },
        { name: 'untyped', inputSchema: { type: 'object', properties: { a: {} }, additionalProperties: false } },
    ] };
    for (const tool of probe.tools) assert.throws(() => builder.getConfiguredToolInputSchema(probe, tool), /explicit supported type is required/, tool.name);
});

test('the arguments the Settings tab sends parse against the built schema, whether the AI is off or a model is chosen', () => {
    const tool = config.tools.find((entry) => entry.name === 'security_monitor_settings_update');
    const { schema } = compiled(tool);
    const form = { aiRobotId: '', aiCodingAgent: '', aiModel: '', learningWindowHours: 24, retention: { recordsDays: 30 }, knownBad: [] };
    for (const [label, input] of [
        ['AI off', settingsPatch(form)],
        ['a model', settingsPatch({ ...form, aiRobotId: 'robot-123', aiCodingAgent: 'claude', aiModel: 'sonnet' })],
        ['private-home choices', settingsPatch(form, { 'AchillesIDE/gitAgent': true })],
    ]) {
        const result = schema.safeParse(input);
        assert.equal(result.success, true, `${label}: ${JSON.stringify(result.error?.issues)}`);
    }
    assert.equal(settingsPatch(form).ai.model, '', 'an empty string means off');
    // E-mail settings are refused by the schema as well as by the monitor.
    assert.equal(schema.safeParse({ email: { enabled: true } }).success, false);
});
