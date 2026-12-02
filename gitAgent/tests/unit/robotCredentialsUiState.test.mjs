import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { getRememberedGitIdentity, getRememberedGithubConnection } from '../../IDE-plugins/git-tool-button/components/git-panel/git-panel-utils.js';
import { GitCredentialsPrompt } from '../../IDE-plugins/git-tool-button/components/git-credentials-prompt/git-credentials-prompt.js';

const base = new URL('../../IDE-plugins/git-tool-button/components/', import.meta.url);

test('Authentication exposes robot selection and independent GitHub/token controls', async () => {
    const html = await fs.readFile(new URL('git-robot-credentials/git-robot-credentials.html', base), 'utf8');
    assert.match(html, /Use as my git robot/);
    assert.match(html, /Ploinky uses this robot for workspace Git operations/);
    assert.match(html, /data-local-action="connectGithub"/);
    assert.match(html, /data-local-action="saveToken"/);
    assert.doesNotMatch(html, /administrator|Use as my git agent|Robot access/);
    const prompt = await fs.readFile(new URL('git-credentials-prompt/git-credentials-prompt.html', base), 'utf8');
    assert.equal((prompt.match(/<git-robot-credentials /g) || []).length, 1);
    assert.doesNotMatch(prompt, /gitCredentialsName|gitCredentialsToken/);
});

test('retired browser identity and GitHub connection are never read', () => {
    const previous = globalThis.localStorage;
    globalThis.localStorage = { getItem() { throw new Error('Retired storage must not be read'); } };
    try {
        assert.deepEqual(getRememberedGitIdentity(), { name: '', email: '' });
        assert.equal(getRememberedGithubConnection(), null);
    } finally { globalThis.localStorage = previous; }
});

test('Authentication uses robot actions while Preferences keeps its own Save and Cancel', () => {
    const prompt = Object.create(GitCredentialsPrompt.prototype);
    prompt.state = { activeTab: 'authentication', authMethod: 'token' };
    prompt.credentialsButtons = {};
    prompt.closeButton = {};
    prompt.updateCredentialsButtons();
    assert.equal(prompt.credentialsButtons.hidden, true);
    assert.equal(prompt.closeButton.hidden, false);
    prompt.state.activeTab = 'preferences';
    prompt.updateCredentialsButtons();
    assert.equal(prompt.credentialsButtons.hidden, false);
});
