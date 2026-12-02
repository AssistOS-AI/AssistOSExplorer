import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { robotAuthFixture } from '../helpers/robotAuthFixture.mjs';
import { getGithubAuthStatus, storeManualGitAuthToken, beginGithubDeviceFlow, pollGithubDeviceFlow, disconnectGithubAuth } from '../../lib/github-auth.mjs';
import { selectGitRobot, readRobotCredentials } from '../../lib/robot-credentials.mjs';

function mockGithub(t) {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        calls.push({ url, options });
        if (String(url).endsWith('/device/code')) return Response.json({ device_code: 'device-secret', user_code: 'ABCD-EFGH', expires_in: 900, interval: 5 });
        if (String(url).endsWith('/oauth/access_token')) return Response.json({ access_token: 'oauth-secret' });
        if (String(url).endsWith('/user/emails')) return Response.json([{ email: 'git@example.com', primary: true, verified: true }]);
        return Response.json({ login: 'git-user', name: 'Git User', email: 'git@example.com' });
    });
    return calls;
}

test('manual token is stored only on the explicit robot, without migrating retired user credentials', async t => {
    const f = await robotAuthFixture(t);
    mockGithub(t);
    const legacy = path.join(f.workspaceRoot, '.data', 'agents', 'gitAgent', 'github-auth');
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.json'), 'retired-user-credential');
    assert.equal((await getGithubAuthStatus(f.options())).tokenStored, false);
    const saved = await storeManualGitAuthToken({ ...f.options('alice', 'robot-builder'), token: 'manual-secret' });
    assert.equal(saved.robot.id, 'robot-builder');
    assert.equal(saved.activeRobotId, 'robot-default');
    assert.equal(JSON.stringify(saved).includes('manual-secret'), false);
    assert.equal((await readRobotCredentials(f.options('bob', 'robot-builder'))).token, 'manual-secret');
    assert.equal((await getGithubAuthStatus(f.options('bob'))).tokenStored, false);
    assert.equal(await fs.readFile(path.join(legacy, 'old.json'), 'utf8'), 'retired-user-credential');
    assert.ok(f.calls.every(call => !call.tool.startsWith('dpu_')));
});

test('GitHub flow stays bound to its robot when the user changes the active robot', async t => {
    const f = await robotAuthFixture(t);
    mockGithub(t);
    const options = f.options('alice', 'robot-builder');
    await storeManualGitAuthToken({ ...options, token: 'manual-secret' });
    const started = await beginGithubDeviceFlow(options);
    assert.equal(started.pending.userCode, 'ABCD-EFGH');
    assert.equal(JSON.stringify(started).includes('device-secret'), false);
    assert.equal((await getGithubAuthStatus(f.options('bob', 'robot-builder'))).pending, null);
    await selectGitRobot(f.options('alice', 'robot-default'));
    const completed = await pollGithubDeviceFlow(options);
    assert.deepEqual(completed.robot.credentials.methods, { github: true, token: true });
    assert.equal(completed.robot.credentials.githubUser.login, 'git-user');
    assert.equal(completed.activeRobotId, 'robot-default');
    assert.equal((await readRobotCredentials(f.options())).token, '');
    assert.equal((await readRobotCredentials(options)).token, 'oauth-secret');
    const disconnected = await disconnectGithubAuth({ ...options, method: 'github' });
    assert.deepEqual(disconnected.robot.credentials.methods, { github: false, token: true });
    assert.equal((await readRobotCredentials(options)).token, 'manual-secret');
});

test('failed robot save never reports a successful login', async t => {
    const f = await robotAuthFixture(t);
    mockGithub(t);
    const createAgentClient = async (...args) => {
        const client = await f.options().createAgentClient(...args), call = client.callTool;
        client.callTool = (tool, input) => tool === 'robot_git_credentials_update' ? { ok: false, message: 'Storage unavailable' } : call(tool, input);
        return client;
    };
    await assert.rejects(storeManualGitAuthToken({ ...f.options(), createAgentClient, token: 'sentinel-secret' }), /Storage unavailable/);
    assert.equal((await getGithubAuthStatus(f.options())).tokenStored, false);
});
