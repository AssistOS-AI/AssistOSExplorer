import test from 'node:test';
import assert from 'node:assert/strict';
import { GitRobotCredentials } from '../../IDE-plugins/git-tool-button/components/git-robot-credentials/git-robot-credentials.js';

function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
function fixture(service = {}) {
    const nodes = new Map();
    const node = key => {
        if (!nodes.has(key)) nodes.set(key, { value: '', textContent: '', disabled: false, hidden: false, options: [], checkValidity: () => true });
        return nodes.get(key);
    };
    const panel = { service, refreshGithubAuthStatus: async () => {}, ensureCredentialsGate: async () => false,
        updateCommitButtons() {}, state: { identityPrompt: {}, authPrompt: {} } };
    const element = { closest: selector => selector === 'git-panel' ? { webSkelPresenter: panel } : null };
    const presenter = new GitRobotCredentials(element, () => {});
    presenter.node = node;
    presenter.button = node;
    presenter.select = node('select');
    presenter.robotId = 'robot-one';
    presenter.visible = true;
    presenter.status = { activeRobotId: 'robot-default' };
    presenter.project = status => { presenter.status = status; presenter.robotId = status.robot.id; };
    return { presenter, panel, node };
}
const status = id => ({ robot: { id, credentials: { methods: { github: true } } }, activeRobotId: 'robot-default', robots: [], pending: null });

test('late status for the previous robot cannot replace the inspected robot', async () => {
    const first = deferred();
    const { presenter } = fixture({ githubAuthStatus: async ({ robotId }) => robotId === 'robot-one' ? first.promise : { github: status(robotId) } });
    const pending = presenter.load('robot-one');
    await presenter.load('robot-two');
    first.resolve({ github: status('robot-one') });
    await pending;
    assert.equal(presenter.robotId, 'robot-two');
});

test('late GitHub poll after switching robots cannot change the page or resume actions', async () => {
    const response = deferred();
    const calls = [];
    const { presenter, panel } = fixture({ pollGithubDeviceFlow: async args => { calls.push(args); return response.promise; } });
    panel.refreshGithubAuthStatus = async () => { throw new Error('Must not refresh stale poll'); };
    const polling = presenter.poll('robot-one', presenter.version);
    presenter.version++;
    presenter.robotId = 'robot-two';
    response.resolve({ github: status('robot-one') });
    await polling;
    assert.equal(presenter.robotId, 'robot-two');
    assert.deepEqual(calls, [{ robotId: 'robot-one' }]);
});

test('robot mutations disable duplicate clicks and bind the action to the inspected robot', async () => {
    const response = deferred(), calls = [];
    const { presenter, node } = fixture({ selectGitRobot: async robotId => { calls.push(robotId); return response.promise; }, githubAuthStatus: async ({ robotId }) => ({ github: status(robotId) }) });
    const save = presenter.useRobot();
    assert.equal(node('configuration').disabled, true);
    assert.equal(presenter.select.disabled, true);
    await presenter.useRobot();
    assert.deepEqual(calls, ['robot-one']);
    response.resolve({ ok: true });
    await save;
    assert.equal(presenter.select.disabled, false);
    assert.equal(node('message').textContent, 'This is now your Git robot.');
});

test('failed save is visible and a token draft never changes storage until Save', async () => {
    const calls = [];
    const { presenter, node } = fixture({ storeManualGitToken: async (...args) => { calls.push(args); throw new Error('Storage unavailable'); } });
    node('token').value = 'new-secret';
    assert.equal(calls.length, 0);
    await presenter.saveToken();
    assert.deepEqual(calls, [['new-secret', { robotId: 'robot-one' }]]);
    assert.equal(node('token').value, '');
    assert.equal(node('message').textContent, 'Storage unavailable');
    assert.equal(presenter.busy, false);
});

test('closing the panel cancels polling and invalidates in-flight UI responses', async () => {
    const response = deferred();
    const { presenter } = fixture({ githubAuthStatus: () => response.promise });
    const loading = presenter.load('robot-one');
    presenter.setContext({ visible: false });
    response.resolve({ github: status('robot-two') });
    await loading;
    assert.equal(presenter.robotId, 'robot-one');
});

test('Changing authentication method only submits a configured method different from the saved choice', async () => {
    const { presenter, node } = fixture();
    presenter.status = { robot: { credentials: { activeMethod: 'github', methods: { github: true, token: true } } } };
    let saves = 0;
    presenter.run = () => { saves++; };
    node('method').value = 'github';
    await presenter.saveMethod();
    assert.equal(saves, 0);
    node('method').value = 'token';
    await presenter.saveMethod();
    assert.equal(saves, 1);
    node('method').value = 'token';
    presenter.status.robot.credentials.methods.token = false;
    await presenter.saveMethod();
    assert.equal(saves, 1);
    assert.equal(node('method').value, 'token');
    assert.equal(node('message').textContent, 'Save a token to use it for Git operations.');
});

test('completed GitHub login fills untouched identity fields while preserving a typed name', async () => {
    const connected = status('robot-one');
    connected.robot.credentials.name = 'GitHub Name';
    connected.robot.credentials.email = 'github@example.com';
    const { presenter, node } = fixture({ pollGithubDeviceFlow: async () => ({ github: connected }) });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    presenter.status = status('robot-one');
    node('name').value = 'My draft name';
    await presenter.poll('robot-one', presenter.version);
    assert.equal(node('name').value, 'My draft name');
    assert.equal(node('email').value, 'github@example.com');
    assert.equal(node('saveIdentity').disabled, false);
    assert.equal(node('saveToken').disabled, true);
});

test('completed GitHub login updates both untouched identity fields and leaves nothing to save', async () => {
    const connected = status('robot-one');
    connected.robot.credentials.name = 'GitHub Name';
    connected.robot.credentials.email = 'github@example.com';
    const { presenter, node } = fixture({ pollGithubDeviceFlow: async () => ({ github: connected }) });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    presenter.status = status('robot-one');
    node('method').options = [{ value: 'github', disabled: true }, { value: 'token', disabled: true }];
    await presenter.poll('robot-one', presenter.version);
    assert.equal(node('name').value, 'GitHub Name');
    assert.equal(node('email').value, 'github@example.com');
    assert.equal(node('saveIdentity').disabled, true);
    assert.ok(node('method').options.every(option => !option.disabled));
});

test('save buttons follow valid changes, reverted drafts, and busy state', () => {
    const { presenter, node } = fixture();
    presenter.status = { robot: { credentials: { name: 'Saved', email: 'saved@example.com' } } };
    node('name').value = 'Saved';
    node('email').value = 'saved@example.com';
    presenter.updateSaveButtons();
    assert.equal(node('saveIdentity').disabled, true);
    assert.equal(node('saveToken').disabled, true);
    node('name').value = 'Changed';
    node('token').value = 'new-token';
    presenter.updateSaveButtons();
    assert.equal(node('saveIdentity').disabled, false);
    assert.equal(node('saveToken').disabled, false);
    node('email').checkValidity = () => false;
    presenter.updateSaveButtons();
    assert.equal(node('saveIdentity').disabled, true);
    node('email').checkValidity = () => true;
    node('name').value = ' Saved ';
    node('token').value = '  ';
    presenter.updateSaveButtons();
    assert.equal(node('saveIdentity').disabled, true);
    assert.equal(node('saveToken').disabled, true);
    node('name').value = 'Changed';
    node('token').value = 'new-token';
    presenter.busy = true;
    presenter.updateSaveButtons();
    assert.equal(node('saveIdentity').disabled, true);
    assert.equal(node('saveToken').disabled, true);
});

test('Copy and Open link opens verification before the clipboard promise settles', async t => {
    const { presenter, node } = fixture();
    const clipboard = deferred();
    presenter.status.pending = { userCode: 'TEST-CODE' };
    node('verification-link').href = 'https://github.com/login/device';
    const calls = [];
    presenter.copyGithubCode = () => { calls.push('copy'); return clipboard.promise; };
    const previousWindow = globalThis.window;
    globalThis.window = { open: (...args) => calls.push(args) };
    t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
    const copying = presenter.copyAndOpenGithub();
    assert.deepEqual(calls, ['copy', ['https://github.com/login/device', '_blank', 'noopener,noreferrer']]);
    clipboard.resolve(true);
    assert.equal(await copying, true);
});
