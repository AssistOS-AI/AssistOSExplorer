const GITHUB_VERIFICATION_URL = 'https://github.com/login/device';
const GITHUB_RETRY_DELAY_MS = 30_000;

function configuredActiveMethod(credentials) {
    const method = credentials?.activeMethod;
    return credentials?.methods?.[method] ? method : '';
}

export class GitRobotCredentials {
    constructor(element, invalidate) {
        this.element = element;
        this.invalidate = invalidate;
        this.version = 0;
        this.visible = false;
        this.invalidate();
    }
    beforeRender() {}
    node(role) { return this.element.querySelector(`[data-role="${role}"]`); }
    button(action) { return this.element.querySelector(`[data-local-action="${action}"]`); }
    get panel() { return this.element.closest('git-panel')?.webSkelPresenter; }
    get service() { return this.panel?.service; }
    afterRender() {
        this.select = this.element.querySelector('#gitRobotSelect');
        this.onChange = () => {
            this.robotId = this.select.value;
            this.node('token').value = '';
            void this.inspectRobot(this.robotId);
        };
        this.select.addEventListener('change', this.onChange);
        this.onMethodChange = () => { void this.saveMethod(); };
        this.node('method').addEventListener('change', this.onMethodChange);
        this.onInput = () => this.updateSaveButtons();
        this.element.addEventListener('input', this.onInput);
        this.onFocus = () => {
            if (this.visible && this.status?.pending && !this.busy) {
                clearTimeout(this.timer);
                void this.poll(this.robotId, this.version);
            }
        };
        window.addEventListener('focus', this.onFocus);
        const context = this.element.closest('git-credentials-prompt')?.webSkelPresenter?.getRobotCredentialsContext?.();
        if (context) { this.visible = false; this.setContext(context); }
    }
    afterUnload() {
        this.version++;
        clearTimeout(this.timer);
        this.select?.removeEventListener('change', this.onChange);
        this.node('method')?.removeEventListener('change', this.onMethodChange);
        this.element.removeEventListener('input', this.onInput);
        window.removeEventListener('focus', this.onFocus);
    }
    setContext({ visible = false } = {}) {
        const opening = visible && !this.visible;
        this.visible = visible;
        if (opening && this.select) void this.inspectRobot();
        if (!visible) { clearTimeout(this.timer); this.version++; }
    }
    message(text) { if (this.node('message')) this.node('message').textContent = text; }
    async load(robotId, updateIdentity = true) {
        const version = ++this.version;
        clearTimeout(this.timer);
        this.node('configuration').disabled = true;
        this.button('useRobot').disabled = true;
        this.loadingRobotId = robotId;
        this.node('content').hidden = true;
        this.node('loading').hidden = false;
        this.button('retryLoad').hidden = true;
        this.message('');
        try {
            const { github } = await this.service.githubAuthStatus(robotId ? { robotId } : {});
            if (version !== this.version) return;
            this.project(github, updateIdentity);
            this.node('loading').hidden = true;
            this.node('content').hidden = false;
            this.message(github.selectionReset ? 'Your previous Git robot was removed. Using the workspace default.' : '');
            return true;
        } catch (error) {
            if (version !== this.version) return false;
            this.node('loading').hidden = true;
            this.button('retryLoad').hidden = false;
            this.message(error.message || 'Could not load Git robots.');
            return false;
        }
    }
    async inspectRobot(robotId) {
        if (await this.load(robotId)) await this.startGithubAuthorization();
    }
    retryLoad() { return this.inspectRobot(this.loadingRobotId); }
    get selectedMethod() { return this.node('github-method').checked ? 'github' : 'token'; }
    set selectedMethod(method) {
        this.node('github-method').checked = method === 'github';
        this.node('token-method').checked = method === 'token';
    }
    showMethodSettings() {
        const method = this.selectedMethod;
        this.node('github-settings').hidden = method !== 'github';
        this.node('token-settings').hidden = method !== 'token';
    }
    project(status, updateIdentity = true) {
        const robotChanged = this.status?.robot?.id !== status.robot.id;
        const previousIdentity = this.status?.robot?.credentials || {};
        this.status = status;
        this.robotId = status.robot.id;
        this.select.replaceChildren(...status.robots.map(robot => {
            const option = document.createElement('option');
            option.value = robot.id;
            option.textContent = robot.name;
            return option;
        }));
        this.select.value = this.robotId;
        const active = status.robots.find(robot => robot.id === status.activeRobotId);
        this.node('active').textContent = active?.name || 'default';
        const selected = this.robotId === status.activeRobotId;
        this.button('useRobot').hidden = selected;
        this.button('useRobot').disabled = selected;
        this.node('workspace').hidden = !status.robot.isDefault;
        const credentials = status.robot.credentials || {};
        const methods = credentials.methods || {};
        for (const field of ['name', 'email']) {
            if (updateIdentity || this.node(field).value.trim() === (previousIdentity[field] || '')) {
                this.node(field).value = credentials[field] || '';
            }
        }
        this.node('github-status').textContent = methods.github ? `Connected as ${credentials.githubUser?.login || credentials.githubLogin || 'GitHub user'}` : 'Not connected';
        this.node('token-status').textContent = methods.token ? 'Stored securely on this robot' : 'Not configured';
        this.node('token-hint').hidden = Boolean(methods.token);
        this.node('github-check').hidden = !methods.github;
        this.node('token-check').hidden = !methods.token;
        this.button('disconnectGithub').hidden = !methods.github;
        const activeMethod = configuredActiveMethod(credentials);
        const githubDisconnected = this.selectedMethod === 'github' && previousIdentity.methods?.github && !methods.github;
        if (robotChanged) {
            this.selectedMethod = status.pending ? 'github' : activeMethod || 'github';
        } else if (!githubDisconnected && activeMethod && activeMethod !== configuredActiveMethod(previousIdentity)) {
            this.selectedMethod = activeMethod;
        }
        this.showMethodSettings();
        this.node('pending').hidden = !status.pending;
        this.node('code').value = status.pending?.userCode || '';
        this.node('configuration').disabled = false;
        this.updateSaveButtons();
        this.scheduleGithubPoll();
    }
    scheduleGithubPoll() {
        clearTimeout(this.timer);
        const pending = this.status?.pending;
        if (pending && this.visible) {
            const robotId = this.robotId, version = this.version;
            this.timer = setTimeout(() => this.poll(robotId, version), Math.max(5, pending.interval || 5) * 1000);
        }
    }
    async poll(robotId, version) {
        if (version !== this.version || !this.visible || this.githubPoll?.version === version) return;
        let poll;
        try {
            poll = { robotId, version, request: this.service.pollGithubDeviceFlow({ robotId }) };
            this.githubPoll = poll;
            const { github } = await poll.request;
            if (version !== this.version || !this.visible) return;
            const recovering = this.node('pending').hidden;
            this.project(github, false);
            if (github.pending) {
                if (recovering) this.message('');
            } else if (github.robot.credentials?.methods?.github) {
                this.message('GitHub connected and active.');
                await this.refreshActive();
            } else {
                this.message('');
                await this.startGithubAuthorization();
            }
        } catch (error) {
            if (version !== this.version || !this.visible) return;
            this.node('pending').hidden = true;
            this.node('code').value = '';
            this.message(error.message || 'Could not verify GitHub sign-in.');
            this.scheduleGithubPoll();
        } finally {
            if (this.githubPoll === poll) this.githubPoll = null;
        }
    }
    async refreshActive() {
        await this.panel.refreshGithubAuthStatus({ silent: true });
        const ready = await this.panel.ensureCredentialsGate();
        if (!ready) {
            this.panel.state.identityPrompt.visible = false;
            this.panel.state.authPrompt.visible = false;
        }
        this.panel.updateCommitButtons();
    }
    async run(action, success, updateIdentity = true) {
        if (this.busy || !this.robotId) return;
        this.busy = true;
        const robotId = this.robotId;
        const version = ++this.version;
        clearTimeout(this.timer);
        this.select.disabled = true;
        this.node('configuration').disabled = true;
        this.button('useRobot').disabled = true;
        this.message('Saving…');
        try {
            const result = await action(robotId);
            if (result?.ok === false) throw new Error(result.message || result.error || 'Could not save.');
            if (version !== this.version) return;
            if (!await this.load(robotId, updateIdentity)) return;
            await this.refreshActive();
            this.message(success);
        } catch (error) {
            this.message(error.message || 'Could not save robot settings.');
        } finally {
            this.busy = false;
            this.select.disabled = false;
            this.node('configuration').disabled = !this.status;
            this.button('useRobot').disabled = !this.status || this.robotId === this.status.activeRobotId;
            this.updateSaveButtons();
        }
    }
    updateSaveButtons() {
        const credentials = this.status?.robot?.credentials || {};
        const name = this.node('name').value.trim(), email = this.node('email').value.trim();
        const changed = name !== (credentials.name || '') || email !== (credentials.email || '');
        this.button('saveIdentity').disabled = Boolean(this.busy || !changed || !name || !email || !this.node('email').checkValidity());
        this.button('saveToken').disabled = Boolean(this.busy || !this.node('token').value.trim());
    }
    useRobot() { return this.run(robotId => this.service.selectGitRobot(robotId), 'This is now your Git robot.'); }
    saveIdentity() {
        const name = this.node('name').value.trim(), email = this.node('email').value.trim();
        if (!name || !email || !this.node('email').checkValidity()) return this.message('Enter a name and valid email.');
        return this.run(robotId => this.service.saveRobotCredentials({ robotId, name, email }), 'Robot identity saved.');
    }
    async saveMethod() {
        const credentials = this.status?.robot?.credentials;
        const activeMethod = this.selectedMethod;
        if (this.busy) return;
        this.showMethodSettings();
        if (!credentials?.methods?.[activeMethod]) {
            this.message('');
            if (activeMethod === 'github') await this.startGithubAuthorization();
            return;
        }
        if (activeMethod === credentials.activeMethod) {
            this.message('');
            return;
        }
        const robotId = this.robotId;
        await this.run(id => this.service.saveRobotCredentials({ robotId: id, activeMethod }), 'Authentication switched.');
        if (this.robotId !== robotId) return;
        const savedMethod = configuredActiveMethod(this.status?.robot?.credentials);
        if (savedMethod) this.selectedMethod = savedMethod;
        this.showMethodSettings();
    }
    saveToken() {
        const token = this.node('token').value.trim();
        if (!token) return this.message('Enter a token.');
        this.node('token').value = '';
        return this.run(robotId => this.service.storeManualGitToken(token, { robotId }), 'Token saved and active.');
    }
    async copyGithubCode() {
        const code = this.status?.pending?.userCode;
        if (!code) return false;
        let copied = false;
        try {
            await navigator.clipboard.writeText(code);
            copied = true;
        } catch {
            const previousFocus = document.activeElement;
            const field = document.createElement('textarea');
            field.value = code;
            field.setAttribute('readonly', '');
            field.style.cssText = 'position:fixed;left:-10000px;top:0';
            document.body.appendChild(field);
            try {
                field.select();
                copied = document.execCommand('copy');
            } catch { copied = false; }
            finally { field.remove(); previousFocus?.focus(); }
        }
        this.message(copied ? 'GitHub code copied.' : 'Could not copy automatically. Select and copy the code above.');
        return copied;
    }
    copyAndOpenGithub() {
        if (!this.status?.pending?.userCode) return;
        const copying = this.copyGithubCode();
        window.open(GITHUB_VERIFICATION_URL, '_blank', 'noopener,noreferrer');
        return copying;
    }
    async startGithubAuthorization(replacePending = false) {
        if (!this.canStartGithubAuthorization(replacePending)) return;
        const robotId = this.robotId;
        const poll = this.githubPoll;
        this.node('pending').hidden = true;
        this.node('code').value = '';
        await this.run(async id => {
            if (replacePending && poll?.robotId === id) {
                const version = this.version;
                const result = await poll.request.catch(() => null);
                if (version !== this.version || result?.github?.robot.credentials?.methods?.github) return;
            }
            return this.service.startGithubDeviceFlow({ robotId: id });
        }, '', false);
        if (this.robotId !== robotId || !this.visible || this.node('content').hidden) return;
        if (this.canStartGithubAuthorization()) {
            const version = this.version;
            this.timer = setTimeout(() => {
                if (version === this.version) void this.startGithubAuthorization();
            }, GITHUB_RETRY_DELAY_MS);
        } else if (this.node('pending').hidden) {
            this.scheduleGithubPoll();
        }
    }
    canStartGithubAuthorization(replacePending = false) {
        const status = this.status;
        return this.visible && this.robotId && !this.busy && !this.node('content').hidden && this.selectedMethod === 'github'
            && status?.robot?.id === this.robotId && !status.robot.credentials?.methods?.github
            && (replacePending || !(status.pending?.expiresAt > Date.now()));
    }
    regenerateGithubCode() {
        return this.startGithubAuthorization(true);
    }
    async disconnectGithub() {
        const robotId = this.robotId;
        await this.run(id => this.service.disconnectGithubAuth({ robotId: id, method: 'github' }), 'GitHub disconnected from this robot.', false);
        if (this.robotId === robotId) await this.startGithubAuthorization();
    }
}
