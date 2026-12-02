import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function robotAuthFixture(t) {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'git-robot-auth-'));
    t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
    const robots = [
        { id: 'robot-default', name: 'default', isDefault: true, credentials: { configured: false } },
        { id: 'robot-builder', name: 'Builder', isDefault: false, credentials: { configured: false } },
    ];
    const secrets = new Map();
    const calls = [];
    const auth = id => ({ user: { id, roles: ['user'] }, invocationToken: 'verified-invocation', delegations: {
        roboTeamGitCredentials: { token: `delegation-${id}`, targetAgentId: 'agent:AchillesIDE/roboTeamAgent' },
    } });
    const createAgentClient = async (route, options) => ({
        async callTool(tool, input) {
            calls.push({ route, options, tool, input });
            if (tool === 'robot_git_credentials_targets') return { ok: true, robots: structuredClone(robots), userId: 'caller', canAdmin: false };
            const robot = robots.find(robot => robot.id === input.robotId);
            if (!robot) return { ok: false, code: 'ROBOT_NOT_FOUND', message: 'Robot not found.' };
            if (tool === 'robot_git_credentials_read') return { ok: true, metadata: robot.credentials, token: secrets.get(robot.id)?.[robot.credentials.activeMethod] || '' };
            if (tool === 'robot_git_credentials_update') {
                const methods = secrets.get(robot.id) || {};
                if (input.token) methods[input.method] = input.token;
                if (input.removeMethod) delete methods[input.method];
                secrets.set(robot.id, methods);
                const activeMethod = input.activeMethod || robot.credentials.activeMethod || input.method || 'token';
                robot.credentials = { ...robot.credentials, configured: true, readable: true,
                    ...Object.fromEntries(['name','email','githubUser','githubLogin'].filter(key => input[key] !== undefined).map(key => [key,input[key]])),
                    activeMethod: methods[activeMethod] ? activeMethod : Object.keys(methods)[0] || 'token',
                    methods: { github: Boolean(methods.github), token: Boolean(methods.token) },
                };
                return { ok: true, metadata: robot.credentials };
            }
            if (tool === 'robot_git_credentials_delete') { secrets.delete(robot.id); robot.credentials = { configured: false }; return { ok: true, deleted: true }; }
            throw new Error(`Unexpected tool ${tool}`);
        },
        async close() {},
    });
    const options = (id = 'alice', robotId) => ({ workspaceRoot, authInfo: auth(id), createAgentClient, ...(robotId ? { robotId } : {}) });
    return { workspaceRoot, robots, secrets, calls, options };
}
