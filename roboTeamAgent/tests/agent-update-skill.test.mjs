import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copilotSkillset } from '../server/copilot-skillset.mjs';
import { LiveSkillCatalog } from '../server/live-skill-catalog.mjs';
import { RobotSkillsets } from '../server/robot-skillsets.mjs';
import { agentUpdatesEnabled } from '../server/agent-updates.mjs';
import { createRobotSkillCatalog } from '../copilot/src/lib/skills/robotSkillCatalog.mjs';

async function catalogFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-update-catalog-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspaceRoot = await fs.realpath(root);
    const documentation = path.join(workspaceRoot, 'DocumentationSkills');
    const required = path.join(documentation, 'skills', 'human-report');
    await fs.mkdir(required, { recursive: true });
    await fs.writeFile(path.join(required, 'SKILL.md'), '---\nname: human-report\ndescription: Report\n---\n');
    const service = { workspaceRoot,
        robotStore: { dataDir: path.join(workspaceRoot, '.data') },
        repositoriesClient: { listRepositories: async () => [{ name: 'DocumentationSkills', source: documentation, origin: 'workspace' }] },
        discover: async directory => {
            const source = await fs.readFile(path.join(directory, 'SKILL.md'), 'utf8');
            return [{ name: source.match(/^name: (.+)$/m)[1], description: source.match(/^description: (.+)$/m)[1] }];
        },
    };
    const policy = { scopeRoot: workspaceRoot, bindings: {}, overrides: {}, excludedSkills: [], excludedNames: [], excludedSources: [],
        selectors: { skills: [], skillSets: [] } };
    return { service, policy, workspaceRoot };
}

test('the bundled update skill is injected only when the workspace enables live updates', async t => {
    const { service, policy, workspaceRoot } = await catalogFixture(t);
    let enabled = false;
    const catalog = new LiveSkillCatalog(service, { checkAgentUpdates: async () => enabled });
    for (const value of [false, true, false]) {
        enabled = value;
        assert.equal(copilotSkillset().skills.some(entry => entry.name === 'update-agent'), false);
        for (const name of ['default', 'Analyst']) {
            const { entries } = await catalog.resolve({ name }, policy, workspaceRoot);
            const entry = entries.find(skill => skill.name === 'update-agent');
            if (value) assert.ok(entry?.enabled && entry.required && entry.readOnly && entry.builtin, name);
            else assert.equal(entry, undefined);
        }
    }
    enabled = true;
    const capture = await catalog.resolve({ name: 'default' }, policy, workspaceRoot, { includeAgentUpdateSkill: false });
    assert.equal(capture.entries.some(entry => entry.name === 'update-agent'), false);
});

test('each robot turn makes one Router GET and mounts the skill from that turn’s answer', async t => {
    const { service, policy, workspaceRoot } = await catalogFixture(t);
    const runtime = path.join(workspaceRoot, 'agent-sdk');
    await fs.mkdir(path.join(runtime, 'client'), { recursive: true });
    await fs.mkdir(path.join(runtime, 'lib'), { recursive: true });
    await fs.writeFile(path.join(runtime, 'client/generatedRouterDescriptor.mjs'), `
        export const loadVerifiedGeneratedRouterDescriptor = () => ({ requestAuthority: 'router.example' });
        export const resolveGeneratedRouterOperation = (_descriptor, route) => new URL(route, 'http://127.0.0.1:12345');
    `);
    await fs.writeFile(path.join(runtime, 'lib/agentAssertion.mjs'), `
        export const signAgentHttpAssertion = () => 'signed-get';
    `);
    const requests = [];
    let enabled;
    t.mock.method(http, 'request', (url, options, receive) => Object.assign(new EventEmitter(), {
        end(body) {
            requests.push([options.method, url.pathname, body]);
            void receive({ statusCode: enabled ? 200 : 409, async *[Symbol.asyncIterator]() {
                yield Buffer.from(JSON.stringify(enabled ? { enabled: true } : { error: 'agent_updates_disabled' }));
            } });
        },
    }));
    const robot = { id: 'robot-a', name: 'Analyst' };
    const store = { ...service.robotStore, get: async () => robot };
    const skillsets = new RobotSkillsets({ robotStore: store, workspaceRoot, alaCommand: '', repositoriesClient: service.repositoriesClient });
    skillsets.discover = service.discover;
    skillsets.policies = { ensure: async () => policy, read: async () => policy };
    skillsets.live.checkAgentUpdates = () => agentUpdatesEnabled({ PLOINKY_AGENT_LIB_DIR: runtime });
    const sessionId = randomUUID();
    const session = { skillPolicyRef: sessionId };
    const sessionStore = { loadSession: () => session, updateSession: async (_id, change) => change(session) };
    const catalog = createRobotSkillCatalog({ context: { robot, store, skillsets }, sessionStore, workingDir: workspaceRoot });
    const counts = [], mounts = [];
    for (const value of [true, false, true]) {
        enabled = value;
        const turn = await catalog.refresh(sessionId, { execution: true });
        counts.push(requests.length);
        mounts.push((await fs.readdir(turn.skillsDirectory)).includes('update-agent'));
        await turn.release();
    }
    assert.deepEqual(counts, [1, 2, 3]);
    assert.deepEqual(mounts, [true, false, true]);
    assert.deepEqual(requests, Array.from({ length: 3 }, () => ['GET', '/api/marketplace/agent-updates', undefined]));
});

test('RoboTeam manifest requests live-update capability', async () => {
    const manifest = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
    assert.equal(manifest.agentUpdateRequests, true);
});
