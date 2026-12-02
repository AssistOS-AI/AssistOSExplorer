import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
const exec = promisify(execFile);
const tool = new URL('../../tools/git_tool.mjs', import.meta.url).pathname;

test('real commits use each caller’s selected robot and ignore supplied author overrides', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-robot-invocation-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const runtime = path.join(root, 'runtime');
    await fs.mkdir(path.join(runtime, 'client'), { recursive: true });
    await fs.writeFile(path.join(runtime, 'auth.mjs'), 'export const authInfoFromInvocation = value => value;');
    await fs.writeFile(path.join(runtime, 'client', 'AgentMcpClient.mjs'), `
        const robots = [{ id: 'robot-default', name: 'default', isDefault: true, credentials: { configured: true, readable: true, name: 'Workspace Robot', email: 'workspace@example.com', methods: { token: true } } },
            { id: 'robot-builder', name: 'Builder', credentials: { configured: true, readable: true, name: 'Builder Robot', email: 'builder@example.com', methods: { token: true } } }];
        export async function createAgentClient(route, options) {
            if (route !== 'roboTeamAgent' || !options.userDelegationToken) throw new Error('Wrong boundary');
            return { async close() {}, async callTool(tool, input) {
                if (tool === 'robot_git_credentials_targets') return { ok: true, robots };
                if (tool === 'robot_git_credentials_read') return { ok: true, metadata: robots.find(r => r.id === input.robotId).credentials, token: 'private-sentinel' };
                throw new Error('Unexpected tool ' + tool);
            } };
        }`);
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    await exec('git', ['init'], { cwd: repo });
    const call = async (user, name, input) => {
        const payload = JSON.stringify({ input, metadata: { invocation: { user: { id: user, roles: ['user'] }, delegations: { roboTeamGitCredentials: { token: 'user-delegation' } } }, invocationToken: 'verified' } });
        const { spawn } = await import('node:child_process');
        const result = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [tool, name], { cwd: root, env: { ...process.env, WORKSPACE_ROOT: root, GIT_AGENT_DATA_ROOT: root, PLOINKY_AGENT_LIB_DIR: runtime, PLOINKY_INVOCATION_AUTH_MODULE: path.join(runtime, 'auth.mjs') } });
            let stdout = '', stderr = '';
            child.stdout.on('data', chunk => stdout += chunk);
            child.stderr.on('data', chunk => stderr += chunk);
            child.on('error', reject);
            child.on('close', code => code ? reject(new Error(stderr)) : resolve(stdout));
            child.stdin.end(payload);
        });
        assert.equal(result.includes('private-sentinel'), false);
        const parsed = JSON.parse(result);
        assert.equal(parsed.ok, true, result);
        return parsed;
    };
    await call('alice', 'git_robot_select', { robotId: 'robot-builder' });
    for (const [user, expected] of [['alice', 'Builder Robot <builder@example.com>'], ['bob', 'Workspace Robot <workspace@example.com>']]) {
        await fs.writeFile(path.join(repo, 'file.txt'), user);
        await exec('git', ['add', 'file.txt'], { cwd: repo });
        await call(user, 'git_commit', { path: repo, message: user, userName: 'Wrong Author', userEmail: 'wrong@example.com' });
        assert.equal((await exec('git', ['log', '-1', '--format=%an <%ae>'], { cwd: repo })).stdout.trim(), expected);
    }
});
