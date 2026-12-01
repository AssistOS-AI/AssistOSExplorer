import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { canSyncGit } from '../../IDE-plugins/git-tool-button/utils/git-sync-permission.mjs';

const required = ['git_pull', 'git_commit', 'git_push'];
const sdk = (names) => ({ getClient: () => ({ listTools: async () => names.map((name) => ({ name })) }) });

test('Sync requires all three tools in the filtered Router list', async () => {
    assert.equal(await canSyncGit(sdk(required)), true);
    for (const missing of required) {
        assert.equal(await canSyncGit(sdk(required.filter((name) => name !== missing))), false);
    }
    assert.equal(await canSyncGit({ getClient() { throw new Error('offline'); } }), false);
});

test('production-gated Git and skills editor tools retain the policy tag', async () => {
    const git = JSON.parse(await readFile(new URL('../../mcp-config.json', import.meta.url)));
    const explorer = JSON.parse(await readFile(new URL('../../../explorer/mcp-config.json', import.meta.url)));
    const names = [...required, 'git_branch_checkout', 'git_branch_create', 'git_branch_merge', 'git_restore', 'git_stash', 'git_stash_pop', 'git_checkout_conflict', 'git_resolve_conflict', 'git_clone_repository', 'git_submodule_add', 'git_init_repository', 'git_create_github_repository', 'git_remote_set'];
    for (const name of names) assert.ok(git.tools.find((tool) => tool.name === name)?.tags?.includes('prod-disabled'), name);
    for (const name of ['add_skills_manifest_repo', 'set_skills_manifest_skill_enabled', 'remove_skills_manifest_repo']) assert.ok(explorer.tools.find((tool) => tool.name === name)?.tags?.includes('prod-disabled'), name);
});

test('Git action controls follow the filtered tool list', async () => {
    const { createGitCommitUI } = await import('../../IDE-plugins/git-tool-button/components/git-panel/git-panel-ui.js');
    const updates = [];
    const state = { availableGitTools: [], repoOverviews: [], selectedFilesByRepo: {}, identityPrompt: {}, authPrompt: {} };
    const ui = createGitCommitUI({
        element: { querySelector: (selector) => selector === 'git-commit-actions' ? { webSkelPresenter: { setState: (value) => updates.push(value) } } : null },
        state,
    });
    ui.updateCommitButtons();
    assert.deepEqual(updates.at(-1).hiddenActions, ['commit', 'commitPush', 'push', 'stash', 'unstash', 'pull', 'pullRebase']);
    assert.equal(updates.at(-1).commitAvailable, false);
    state.availableGitTools = ['git_commit', 'git_push', 'git_pull', 'git_stash', 'git_stash_pop'];
    ui.updateCommitButtons();
    assert.deepEqual(updates.at(-1).hiddenActions, []);
    assert.equal(updates.at(-1).commitAvailable, true);
});

test('commit and conflict settings follow their own tool capabilities', async () => {
    const { GitCommitActions } = await import('../../IDE-plugins/git-tool-button/components/git-commit-actions/git-commit-actions.js');
    const { GitCredentialsPrompt } = await import('../../IDE-plugins/git-tool-button/components/git-credentials-prompt/git-credentials-prompt.js');
    const commit = new GitCommitActions({}, () => {});
    commit.commitMessageGroup = { hidden: false };
    commit.setState({ syncAvailable: false, commitAvailable: true });
    assert.equal(commit.commitMessageGroup.hidden, false);
    commit.setState({ commitAvailable: false });
    assert.equal(commit.commitMessageGroup.hidden, true);
    const prompt = new GitCredentialsPrompt({ classList: { toggle() {} } }, () => {});
    prompt.conflictGroup = { hidden: false };
    prompt.setState({ syncAvailable: true, resolveAvailable: false });
    assert.equal(prompt.conflictGroup.hidden, true);
    prompt.setState({ syncAvailable: false, resolveAvailable: true });
    assert.equal(prompt.conflictGroup.hidden, false);
});

test('the credentials template restricts conflict controls independently of repository visibility', async () => {
    const { readFile } = await import('node:fs/promises');
    const template = await readFile(new URL('../../IDE-plugins/git-tool-button/components/git-credentials-prompt/git-credentials-prompt.html', import.meta.url), 'utf8');
    const group = template.match(/<section[^>]*data-conflict-group[^>]*>([\s\S]*?)<\/section>/);
    assert.ok(group);
    assert.match(group[1], /id="gitCredentialsAutoresolve"/);
    assert.doesNotMatch(group[1], /id="gitCredentialsShowAgentRepos"/);
});
