import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { importFromSibling } from '../../tests/helpers/sibling-roots.mjs';

// Ploinky's AgentServer builds each tool's argument schema from mcp-config.json with this module and passes only the
// parsed arguments to the tool, so a field that is not declared never reaches RoboTeam.
const { getConfiguredToolInputSchema } = await importFromSibling('ploinky', 'Agent/server/toolInputSchemaCache.mjs');
const config = JSON.parse(await fs.readFile(new URL('../mcp-config.json', import.meta.url), 'utf8'));
const tool = name => config.tools.find(entry => entry.name === name);
const parse = (entry, input, owner = config) => getConfiguredToolInputSchema(owner, entry).schema.parse(input);

const ROBOT_ID = 'slow-stop-a1b2c3';
const TASK_ID = '5b1f2c8e-3a4d-4e6f-9a0b-1c2d3e4f5a6b';

test('every stop tool accepts an optional task id and passes it on', () => {
    for (const name of ['stopSimpleALATaskForRobot', 'stopDesktopTaskForRobot', 'stopBrowserTaskForRobot']) {
        const entry = tool(name);
        assert.equal(entry.inputSchema.taskId?.type, 'string', name);
        assert.equal(entry.inputSchema.taskId.optional, true, name);
        assert.deepEqual(parse(entry, { robotId: ROBOT_ID, taskId: TASK_ID, undeclared: 'x' }), { robotId: ROBOT_ID, taskId: TASK_ID }, name);
        assert.deepEqual(parse(entry, { robotId: ROBOT_ID }), { robotId: ROBOT_ID }, `${name} without a task id is unchanged`);
        // An empty id would otherwise fall back to stopping whichever task is active.
        assert.throws(() => parse(entry, { robotId: ROBOT_ID, taskId: '' }), undefined, `${name} refuses an empty task id`);
    }
    // The schema these tools had before: robotId alone, which silently dropped a task id.
    const robotOnly = { ...tool('stopSimpleALATaskForRobot'), inputSchema: { robotId: tool('stopSimpleALATaskForRobot').inputSchema.robotId } };
    assert.deepEqual(parse(robotOnly, { robotId: ROBOT_ID, taskId: TASK_ID }, { tools: [robotOnly] }), { robotId: ROBOT_ID });
});

test('every start tool accepts an optional expected folder identity and passes it on', () => {
    for (const name of ['startSimpleALATaskForRobot', 'startDesktopTaskForRobot', 'startBrowserTaskForRobot']) {
        const entry = tool(name);
        assert.equal(entry.inputSchema.expectedCwdIdentity?.optional, true, name);
        const input = { robotId: ROBOT_ID, cwd: '/workspace/work', task: 'Work' };
        assert.equal(parse(entry, { ...input, expectedCwdIdentity: '16777234:9145829' }).expectedCwdIdentity, '16777234:9145829', name);
        assert.equal('expectedCwdIdentity' in parse(entry, input), false, `${name} without an identity is unchanged`);
    }
});

test('the status tool documents whether the run may still be going', () => {
    assert.match(tool('getTaskStatusForRobot').description, /runActive/u);
});

test('the simple task tool accepts an optional boolean pinRobot, passes it on and refuses any other type', () => {
    const entry = tool('startSimpleALATaskForRobot');
    assert.equal(entry.inputSchema.pinRobot?.type, 'boolean');
    assert.equal(entry.inputSchema.pinRobot.optional, true);
    assert.match(entry.inputSchema.pinRobot.description, /never moves this task/u);
    const input = { robotId: ROBOT_ID, cwd: '/workspace/work', task: 'Work' };
    assert.equal(parse(entry, { ...input, pinRobot: true }).pinRobot, true);
    assert.equal(parse(entry, { ...input, pinRobot: false }).pinRobot, false);
    assert.equal('pinRobot' in parse(entry, input), false, 'without the field the input is unchanged');
    for (const malformed of ['true', 1, null, {}]) assert.throws(() => parse(entry, { ...input, pinRobot: malformed }), undefined, JSON.stringify(malformed));
});

test('the status tool documents the pinned field', () => {
    assert.match(tool('getTaskStatusForRobot').description, /pinned/u);
});
