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
            void this.load(this.robotId);
        };
        this.select.addEventListener('change', this.onChange);
        this.onMethodChange = () => { void this.saveMethod(); };
        this.node('method').addEventListener('change', this.onMethodChange);
        this.onVerificationClick = () => { void this.copyGithubCode(); };
        this.node('verification-link').addEventListener('click', this.onVerificationClick);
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
        this.node('verification-link')?.removeEventListener('click', this.onVerificationClick);
        this.element.removeEventListener('input', this.onInput);
        window.removeEventListener('focus', this.onFocus);
    }
    setContext({ visible = false } = {}) {
        const opening = visible && !this.visible;
        this.visible = visible;
        if (opening && this.select) void this.load();
        if (!visible) { clearTimeout(this.timer); this.version++; }
    }
    message(text) { if (this.node('message')) this.node('message').textContent = text; }
    async load(robotId) {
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
            this.project(github);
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
    retryLoad() { return this.load(this.loadingRobotId); }
    project(status, updateIdentity = true) {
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
        this.node('github-check').hidden = !methods.github;
        this.node('token-check').hidden = !methods.token;
        this.button('disconnectGithub').hidden = !methods.github;
        this.button('connectGithub').hidden = Boolean(methods.github);
        this.node('method').value = credentials.activeMethod || 'token';
        for (const option of this.node('method').options) option.disabled = false;
        this.node('pending').hidden = !status.pending;
        this.node('code').textContent = status.pending?.userCode || '';
        this.node('configuration').disabled = false;
        this.updateSaveButtons();
        clearTimeout(this.timer);
        if (status.pending && this.visible) {
            const robotId = this.robotId, version = this.version;
            this.timer = setTimeout(() => this.poll(robotId, version), Math.max(5, status.pending.interval) * 1000);
        }
    }
    async poll(robotId, version) {
        if (this.pollingVersion === version) return;
        this.pollingVersion = version;
        try {
            const { github } = await this.service.pollGithubDeviceFlow({ robotId });
            if (version !== this.version || !this.visible) return;
            this.project(github, false);
            if (!github.pending) { this.message(github.robot.credentials?.methods?.github ? 'GitHub connection updated.' : 'GitHub authorization ended. Connect again.'); await this.refreshActive(); }
        } catch (error) { if (version === this.version) this.message(error.message); }
        finally { if (this.pollingVersion === version) this.pollingVersion = null; }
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
    async run(action, success) {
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
            if (!await this.load(robotId)) return;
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
        const activeMethod = this.node('method').value;
        if (this.busy) return;
        if (!credentials?.methods?.[activeMethod]) {
            this.message(activeMethod === 'github' ? 'Connect GitHub to use it for Git operations.' : 'Save a token to use it for Git operations.');
            return;
        }
        if (activeMethod === credentials.activeMethod) return;
        const robotId = this.robotId;
        await this.run(id => this.service.saveRobotCredentials({ robotId: id, activeMethod }), 'Authentication method saved.');
        if (this.robotId === robotId) this.node('method').value = this.status?.robot?.credentials?.activeMethod || 'token';
    }
    saveToken() {
        const token = this.node('token').value.trim();
        if (!token) return this.message('Enter a token.');
        this.node('token').value = '';
        return this.run(robotId => this.service.storeManualGitToken(token, { robotId }), 'Token saved on this robot.');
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
        window.open(this.node('verification-link').href, '_blank', 'noopener,noreferrer');
        return copying;
    }
    connectGithub() { return this.run(robotId => this.service.startGithubDeviceFlow({ robotId }), 'Enter the code on GitHub to connect this robot.'); }
    disconnectGithub() { return this.run(robotId => this.service.disconnectGithubAuth({ robotId, method: 'github' }), 'GitHub disconnected from this robot.'); }
}
