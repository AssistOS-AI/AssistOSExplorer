import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { getRememberedGitIdentity, getRememberedGithubConnection } from '../../IDE-plugins/git-tool-button/components/git-panel/git-panel-utils.js';
import { GitCredentialsPrompt } from '../../IDE-plugins/git-tool-button/components/git-credentials-prompt/git-credentials-prompt.js';

const base = new URL('../../IDE-plugins/git-tool-button/components/', import.meta.url);

test('Authentication exposes robot selection and independent GitHub/token controls', async () => {
    const html = await fs.readFile(new URL('git-robot-credentials/git-robot-credentials.html', base), 'utf8');
    assert.match(html, /Use as my git robot/);
    assert.match(html, /Active Git robot<\/div>\s*<strong data-role="active"/);
    assert.match(html, /<select id="gitRobotSelect"><\/select>\s*<p data-role="workspace" hidden>This robot is used when you haven't selected an active Git robot\.<\/p>\s*<\/div>/);
    assert.match(html, /<div class="git-robot-methods">\s*<div class="git-robot-method-picker">[\s\S]*?role="radiogroup"/);
    assert.doesNotMatch(html, /data-local-action="connectGithub"/);
    assert.doesNotMatch(html, /data-local-action="retryGithubAuthorization"/);
    assert.match(html, /<label[^>]+for="gitRobotGithubCode">Enter this code on GitHub<\/label>[\s\S]*?<input id="gitRobotGithubCode"[^>]+type="text" readonly aria-describedby="gitRobotGithubStatus"[\s\S]*?data-local-action="copyAndOpenGithub"[\s\S]*?<p[^>]+id="gitRobotGithubStatus">/);
    assert.match(html, /<label[^>]+for="gitRobotGithubCode">[^<]+<\/label>\s*<button[^>]+data-local-action="regenerateGithubCode" aria-label="Regenerate code" title="Regenerate code">\s*<img[^>]+refresh\.svg[^>]*>\s*<\/button>/);
    assert.doesNotMatch(html, /data-role="verification-link"/);
    assert.match(html, /data-local-action="saveToken"/);
    assert.match(html, /<label[^>]+for="gitRobotToken">Personal access token<\/label>[\s\S]*?<input id="gitRobotToken"[^>]+aria-describedby="gitRobotTokenStatus"[\s\S]*?<p[^>]+id="gitRobotTokenStatus">/);
    assert.doesNotMatch(html, />New token/);
    assert.match(html, /data-role="token-status">Not configured<\/span><span data-role="token-hint">\. Save a token to use it for Git operations\.<\/span>/);
    const groups = [...html.matchAll(/<section class="git-credentials-group([^"]*)">([\s\S]*?)<\/section>/g)];
    assert.equal(groups.length, 2);
    assert.equal(groups[0][1].trim(), 'git-robot-authentication');
    assert.match(groups[0][2], /class="git-robot-selector">\s*<div class="git-robot-choice">\s*<label for="gitRobotSelect">Choose robot<\/label>/);
    assert.doesNotMatch(groups[0][2], /class="git-credentials-group-title">Authentication</);
    assert.match(groups[0][2], /data-local-action="useRobot"/);
    assert.equal((groups[0][2].match(/data-role="method" role="radiogroup"/g) || []).length, 1);
    assert.match(groups[0][2], /<input type="radio" name="gitRobotAuthMethod" data-role="github-method" value="github" checked>/);
    assert.match(groups[0][2], /<input type="radio" name="gitRobotAuthMethod" data-role="token-method" value="token">/);
    assert.doesNotMatch(groups[0][2], /data-role="configure-method"/);
    assert.match(groups[1][2], /Commit identity/);
    assert.match(html, /class="git-robot-description"[^>]*>[^<]+without switching your active robot/);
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
