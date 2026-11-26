import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copilotSkillset } from '../server/copilot-skillset.mjs';
import { LiveSkillCatalog } from '../server/live-skill-catalog.mjs';

test('the bundled update skill is injected only when the workspace enables live updates', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-update-catalog-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspaceRoot = await fs.realpath(root);
    const documentation = path.join(workspaceRoot, 'DocumentationSkills');
    const required = path.join(documentation, 'skills', 'human-report');
    await fs.mkdir(required, { recursive: true });
    await fs.writeFile(path.join(required, 'SKILL.md'), '---\nname: human-report\ndescription: Report\n---\n');
    let enabled = false;
    const catalog = new LiveSkillCatalog({ workspaceRoot,
        robotStore: { dataDir: path.join(workspaceRoot, '.data') },
        repositoriesClient: { listRepositories: async () => [{ name: 'DocumentationSkills', source: documentation, origin: 'workspace' }] },
        discover: async directory => {
            const source = await fs.readFile(path.join(directory, 'SKILL.md'), 'utf8');
            return [{ name: source.match(/^name: (.+)$/m)[1], description: source.match(/^description: (.+)$/m)[1] }];
        },
    }, { checkAgentUpdates: async () => enabled });
    const policy = { scopeRoot: workspaceRoot, bindings: {}, overrides: {}, excludedSkills: [], excludedNames: [], excludedSources: [],
        selectors: { skills: [], skillSets: [] } };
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

test('RoboTeam manifest requests live-update capability', async () => {
    const manifest = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
    assert.equal(manifest.agentUpdateRequests, true);
});
