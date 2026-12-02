import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { robotAuthFixture } from '../helpers/robotAuthFixture.mjs';
import { robotContext, selectGitRobot, updateRobotCredentials, readRobotCredentials, listRobotCredentialTargets, mapRoboTeamFailure } from '../../lib/robot-credentials.mjs';

test('each user starts with default and persists an independent robot preference', async t => {
    const f = await robotAuthFixture(t);
    assert.equal((await robotContext(f.options())).robot.id, 'robot-default');
    await selectGitRobot(f.options('alice', 'robot-builder'));
    assert.equal((await robotContext(f.options())).robot.id, 'robot-builder');
    assert.equal((await robotContext(f.options('bob'))).robot.id, 'robot-default');
    const inspected = await robotContext(f.options('bob', 'robot-builder'));
    assert.equal(inspected.activeRobotId, 'robot-default');
    assert.equal(inspected.robot.id, 'robot-builder');
    f.robots.pop();
    const fallback = await robotContext(f.options());
    assert.equal(fallback.robot.id, 'robot-default');
    assert.equal(fallback.selectionReset, true);
    await assert.rejects(selectGitRobot(f.options('bob', 'missing-robot')), /not found/);
});

test('ordinary users overwrite robot credentials and public responses never expose the token', async t => {
    const f = await robotAuthFixture(t);
    await updateRobotCredentials({ ...f.options('alice', 'robot-builder'), token: 'sentinel-one', method: 'token', name: 'Builder', email: 'builder@example.com' });
    await updateRobotCredentials({ ...f.options('bob', 'robot-builder'), token: 'sentinel-two', method: 'token' });
    await selectGitRobot(f.options('alice', 'robot-builder'));
    assert.equal((await readRobotCredentials(f.options())).token, 'sentinel-two');
    const publicResult = await robotContext(f.options());
    assert.equal(JSON.stringify(publicResult).includes('sentinel'), false);
    assert.equal(publicResult.robot.credentials.name, 'Builder');
    assert.ok(f.calls.every(call => call.options.userDelegationToken.startsWith('delegation-')));
    assert.ok(f.calls.every(call => !call.tool.startsWith('dpu_')));
    const failure = mapRoboTeamFailure(new Error('failed sentinel-two'), 'sentinel-two');
    assert.equal(JSON.stringify(failure).includes('sentinel-two'), false);
});

test('guests cannot list or select credentials and unreadable robot secrets do not fall back', async t => {
    const f = await robotAuthFixture(t);
    const guest = { ...f.options(), authInfo: { user: { id: 'guest', roles: ['guest'] } } };
    assert.equal((await listRobotCredentialTargets(guest)).ok, false);
    await assert.rejects(selectGitRobot(guest), /signed-in/);
    assert.equal(f.calls.length, 0);
    f.robots[0].credentials = { configured: true, readable: false };
    await assert.rejects(readRobotCredentials(f.options()), /unavailable/);
});

test('MCP auth and Git operations delegate to robot storage, never user DPU secrets', async () => {
    const config = JSON.parse(await fs.readFile(new URL('../../mcp-config.json', import.meta.url), 'utf8'));
    for (const tool of config.tools) {
        assert.equal((tool.delegations || []).some(entry => entry.key === 'dpuGitSecrets'), false, tool.name);
    }
    for (const name of ['git_auth_status', 'git_auth_poll', 'git_auth_store_token', 'git_robot_select', 'git_push', 'git_fetch', 'git_commit', 'git_branch_merge']) {
        const tool = config.tools.find(tool => tool.name === name);
        assert.equal(tool.delegations[0].targetAgentId, 'agent:./roboTeamAgent', name);
    }
});
