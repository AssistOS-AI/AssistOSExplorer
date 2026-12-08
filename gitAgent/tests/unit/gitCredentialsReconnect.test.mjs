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
    presenter.selectedMethod = 'github';
    await presenter.saveMethod();
    assert.equal(saves, 0);
    presenter.selectedMethod = 'token';
    await presenter.saveMethod();
    assert.equal(saves, 1);
    presenter.selectedMethod = 'token';
    presenter.status.robot.credentials.methods.token = false;
    await presenter.saveMethod();
    assert.equal(saves, 1);
    assert.equal(presenter.selectedMethod, 'token');
    assert.equal(node('token-settings').hidden, false);
    assert.equal(node('github-settings').hidden, true);
    assert.equal(node('message').textContent, '');
});

test('selecting disconnected GitHub requests a code for the inspected robot only once', async t => {
    const calls = [];
    const disconnected = { ...status('robot-one'), robot: { id: 'robot-one', credentials: { activeMethod: 'token', methods: { token: true } } } };
    const pending = { userCode: 'TEST-CODE', expiresAt: Date.now() + 60000 };
    const { presenter, node } = fixture({
        startGithubDeviceFlow: async args => { calls.push(args); return { ok: true }; },
        githubAuthStatus: async () => ({ github: { ...disconnected, pending } }),
    });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    t.after(() => presenter.setContext({ visible: false }));
    presenter.project(disconnected);
    presenter.selectedMethod = 'github';
    await presenter.saveMethod();
    assert.equal(node('pending').hidden, false);
    assert.equal(node('code').value, pending.userCode);
    assert.equal(node('github-status').textContent, 'Not connected');
    assert.equal(presenter.status.robot.credentials.activeMethod, 'token');
    await presenter.saveMethod();
    assert.deepEqual(calls, [{ robotId: 'robot-one' }]);
});

test('a failed GitHub code request retries automatically without exposing an old code', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const { presenter, node } = fixture({ startGithubDeviceFlow: async args => {
        calls.push(args);
        throw new Error('GitHub unavailable');
    } });
    presenter.status = { robot: { id: 'robot-one', credentials: { activeMethod: 'token', methods: { token: true } } } };
    presenter.selectedMethod = 'github';
    await presenter.saveMethod();
    assert.equal(node('pending').hidden, true);
    assert.equal(node('message').textContent, 'GitHub unavailable');
    t.mock.timers.tick(30_000);
    assert.deepEqual(calls, [{ robotId: 'robot-one' }, { robotId: 'robot-one' }]);
    presenter.setContext({ visible: false });
});

test('disconnecting GitHub keeps its radio selected and generates a new code even with a stored token', async t => {
    const connected = status('robot-one');
    connected.robot.credentials = { activeMethod: 'github', methods: { github: true, token: true } };
    const disconnected = { ...connected, robot: { id: 'robot-one', credentials: { activeMethod: 'token', methods: { token: true } } } };
    const calls = [];
    let github = connected;
    const { presenter, node } = fixture({
        disconnectGithubAuth: async args => {
            calls.push(['disconnect', args]);
            github = disconnected;
        },
        startGithubDeviceFlow: async args => {
            calls.push(['start', args]);
            github = { ...disconnected, pending: { userCode: 'NEW-CODE', expiresAt: Date.now() + 60_000 } };
        },
        githubAuthStatus: async () => ({ github }),
    });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    t.after(() => presenter.setContext({ visible: false }));
    presenter.project(connected);
    node('name').value = 'Unsaved name';
    await presenter.disconnectGithub();
    assert.deepEqual(calls, [['disconnect', { robotId: 'robot-one', method: 'github' }], ['start', { robotId: 'robot-one' }]]);
    assert.equal(presenter.selectedMethod, 'github');
    assert.equal(presenter.status.robot.credentials.activeMethod, 'token');
    assert.equal(node('github-status').textContent, 'Not connected');
    assert.equal(node('code').value, 'NEW-CODE');
    assert.equal(node('name').value, 'Unsaved name');
});

test('manual regeneration replaces a live code and an expired code is replaced automatically', async t => {
    const disconnected = { ...status('robot-one'), robot: { id: 'robot-one', credentials: {} } };
    let pending = { userCode: 'FIRST-CODE', expiresAt: Date.now() + 60_000 };
    let requests = 0;
    const { presenter, node } = fixture({
        pollGithubDeviceFlow: async () => ({ github: { ...disconnected, pending: null } }),
        startGithubDeviceFlow: async () => {
            pending = { userCode: `NEW-CODE-${++requests}`, expiresAt: Date.now() + 60_000 };
        },
        githubAuthStatus: async () => ({ github: { ...disconnected, pending } }),
    });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    t.after(() => presenter.setContext({ visible: false }));
    presenter.project({ ...disconnected, pending });
    await presenter.regenerateGithubCode();
    assert.equal(node('code').value, 'NEW-CODE-1');
    await presenter.poll('robot-one', presenter.version);
    assert.equal(node('code').value, 'NEW-CODE-2');
    presenter.selectedMethod = 'token';
    await presenter.poll('robot-one', presenter.version);
    assert.equal(requests, 2);
    assert.equal(node('pending').hidden, true);
});

for (const connects of [false, true]) {
    test(`regeneration stays enabled during polling when GitHub authorization ${connects ? 'completes' : 'is pending'}`, async t => {
        const connected = status('robot-one');
        const disconnected = { ...connected, robot: { id: 'robot-one', credentials: {} } };
        const pending = { userCode: 'FIRST-CODE', expiresAt: Date.now() + 60_000 };
        let github = { ...disconnected, pending };
        let starts = 0;
        const response = deferred();
        const { presenter, node } = fixture({
            pollGithubDeviceFlow: () => response.promise,
            githubAuthStatus: async () => ({ github }),
            startGithubDeviceFlow: async () => {
                starts++;
                github = { ...disconnected, pending: { ...pending, userCode: 'NEW-CODE' } };
            },
        });
        presenter.project = GitRobotCredentials.prototype.project;
        presenter.select.replaceChildren = () => {};
        t.after(() => presenter.setContext({ visible: false }));
        presenter.project(github);

        const polling = presenter.poll('robot-one', presenter.version);
        assert.equal(node('regenerateGithubCode').disabled, false);
        const regenerating = presenter.regenerateGithubCode();
        assert.equal(starts, 0);

        if (connects) github = connected;
        response.resolve({ github });
        await Promise.all([polling, regenerating]);
        assert.equal(starts, connects ? 0 : 1);
        assert.equal(node('code').value, connects ? '' : 'NEW-CODE');
    });
}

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
    await presenter.poll('robot-one', presenter.version);
    assert.equal(node('name').value, 'GitHub Name');
    assert.equal(node('email').value, 'github@example.com');
    assert.equal(node('saveIdentity').disabled, true);
});

test('one selector follows the saved method after setup completes', async () => {
    const { presenter, node } = fixture();
    const connected = status('robot-one');
    connected.robot.credentials.activeMethod = 'github';
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    presenter.project(connected);
    assert.equal(presenter.selectedMethod, 'github');
    assert.equal(node('github-settings').hidden, false);
    assert.equal(node('token-settings').hidden, true);

    presenter.selectedMethod = 'token';
    await presenter.saveMethod();
    presenter.project(connected);
    assert.equal(node('github-settings').hidden, true);
    assert.equal(node('token-settings').hidden, false);
    assert.equal(presenter.selectedMethod, 'token');
    assert.equal(node('token-hint').hidden, false);
    assert.equal(presenter.status.robot.credentials.activeMethod, 'github');

    presenter.project({ ...connected, robot: { id: 'robot-one', credentials: { activeMethod: 'token', methods: { github: true, token: true } } } });
    assert.equal(presenter.selectedMethod, 'token');
    assert.equal(presenter.status.robot.credentials.activeMethod, 'token');
    assert.equal(node('token-hint').hidden, true);
});

test('opening an unconfigured robot defaults to GitHub without replacing a saved token', async () => {
    const calls = [];
    let credentials = { activeMethod: 'token', methods: {} };
    const { presenter } = fixture({
        startGithubDeviceFlow: async args => {
            calls.push(args.robotId);
            return { ok: true };
        },
        githubAuthStatus: async () => ({ github: { ...status('robot-one'), robot: { id: 'robot-one', credentials } } }),
    });
    presenter.project = GitRobotCredentials.prototype.project;
    presenter.select.replaceChildren = () => {};
    await presenter.inspectRobot();
    assert.equal(presenter.selectedMethod, 'github');
    assert.deepEqual(calls, ['robot-one']);

    credentials = { activeMethod: 'token', methods: { token: true } };
    await presenter.inspectRobot();
    assert.equal(presenter.selectedMethod, 'token');
    assert.deepEqual(calls, ['robot-one']);
    presenter.setContext({ visible: false });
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
    const { presenter } = fixture();
    const clipboard = deferred();
    presenter.status.pending = { userCode: 'TEST-CODE' };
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
