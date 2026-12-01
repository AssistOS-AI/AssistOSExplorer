import test from 'node:test';
import assert from 'node:assert/strict';
import { getMenuItems, executeMenuAction } from '../../IDE-plugins/edit-skills-manifest/menu-contributions.js';

test('skills menu and action require the filtered skills mutation tools', async () => {
    const originalAssistOS = globalThis.assistOS;
    let opened = 0;
    let names = [];
    globalThis.assistOS = {
        appServices: { getClient: () => ({ listTools: async () => names.map(name => ({ name })) }) },
        UI: { showModal: async () => { opened++; return {}; } },
    };
    const input = { context: { isDirectory: true, selectedFsPath: '/workspace' }, plugin: {} };
    try {
        assert.deepEqual(await getMenuItems(input), []);
        await executeMenuAction({ action: 'edit-skills-manifest', context: input.context });
        assert.equal(opened, 0);
        names = ['add_skills_manifest_repo', 'set_skills_manifest_skill_enabled', 'remove_skills_manifest_repo'];
        assert.equal((await getMenuItems(input)).length, 1);
        await executeMenuAction({ action: 'edit-skills-manifest', context: input.context });
        assert.equal(opened, 1);
        names.pop();
        assert.deepEqual(await getMenuItems(input), []);
        globalThis.assistOS.appServices.getClient = () => { throw new Error('offline'); };
        assert.deepEqual(await getMenuItems(input), []);
    } finally {
        globalThis.assistOS = originalAssistOS;
    }
});
