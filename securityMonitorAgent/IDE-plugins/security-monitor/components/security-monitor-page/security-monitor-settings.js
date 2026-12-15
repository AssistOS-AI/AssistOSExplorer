import { TOOLS, normalizeAiCatalog, normalizeSettings, policySaveMessage, retentionLabel, settingsPatch } from './security-monitor-contract.js';
import { clear, el } from './security-monitor-dom.js';
import { RETENTION_MAX_DAYS, agentDisplayName, displaySafe, parseFingerprints, parsePositiveInteger } from './security-monitor-model.js';

const RESOURCE_FIELDS = {
    cpu: { label: 'CPU usage', unit: '% of one core', max: 1_000_000 },
    memory: { label: 'Resident memory', unit: 'MiB' },
    diskIo: { label: 'Disk reads and writes', unit: 'MiB/s' },
    diskWritten: { label: 'Disk writes since start', unit: 'MiB' },
    diskFootprint: { label: 'Disk space in open files', unit: 'MiB' },
    runtime: { label: 'Running time', unit: 'minutes', min: 1, max: 5_256_000 },
};

function resourceField(caption, control, unit = '') {
    return el('div', { className: 'sm-resource-field' },
        el('span', { className: 'sm-resource-caption', text: caption }),
        control, unit ? el('span', { className: 'sm-hint', text: unit }) : null);
}

function diskScope(alerts) {
    return [alerts?.diskIo?.enabled || alerts?.diskWritten?.enabled, alerts?.diskFootprint?.enabled].map(Boolean).join();
}

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

function choices(select, placeholder, entries, selected) {
    if (!select) return;
    const options = [el('option', { value: '', text: placeholder })];
    if (selected && !entries.some(entry => entry.id === selected)) {
        options.push(el('option', { value: selected, text: selected }));
    }
    for (const { id, label } of entries) options.push(el('option', { value: id, text: label || id }));
    clear(select, options);
    select.value = selected;
}

// Opening Settings fetches the catalog only for the selected robot and coding agent.
export class SecurityMonitorSettings {
    constructor(root, { callMonitor, setStatus = () => {}, onSaved = async () => {} }) {
        this.root = root;
        this.callMonitor = callMonitor;
        this.setStatus = setStatus;
        this.onSaved = onSaved;
        this.settings = null;
        this.agents = [];
        this.retentionInputs = new Map();
        this.privateHomeInputs = new Map();
        this.requestId = 0;
        this.loadId = 0;
    }

    initialize() {
        this.robot = role(this.root, 'settings-ai-robot');
        this.codingAgent = role(this.root, 'settings-ai-agent');
        this.model = role(this.root, 'settings-ai-model');
        this.robot?.addEventListener('change', () => {
            this.renderAgents('');
            void this.loadModels();
        });
        this.codingAgent?.addEventListener('change', () => void this.loadModels());
        this.modelHint = role(this.root, 'settings-ai-hint');
        this.learning = role(this.root, 'settings-learning-minutes');
        this.retention = role(this.root, 'settings-retention');
        this.knownBad = role(this.root, 'settings-known-bad');
        this.privateHome = role(this.root, 'settings-private-home');
        this.resourceSection = role(this.root, 'resource-section');
        this.resourceAlerts = role(this.root, 'settings-resource-alerts');
        this.resourceInputs = new Map();
        this.message = role(this.root, 'settings-message');
        this.save = role(this.root, 'settings-save');
        this.save?.addEventListener('click', () => void this.submit());
    }

    setAgents(agents) {
        // Each agent's private-home choice comes from the Agents list (the monitor stores it per agent).
        this.agents = agents.filter((agent) => !agent.isPloinky).map((agent) => ({ agent: agent.agent, scan: agent.scanPrivateHome === true }));
        if (this.settings) this.renderPrivateHome();
    }

    showMessage(message, kind = '') {
        if (!this.message) return;
        this.message.textContent = message;
        this.message.className = `sm-hint ${kind}`.trim();
    }

    async load() {
        const loadId = ++this.loadId;
        this.requestId += 1;
        try {
            const settings = normalizeSettings(await this.callMonitor(TOOLS.settingsGet, {}));
            if (loadId !== this.loadId) return;
            this.settings = settings;
        } catch {
            if (loadId !== this.loadId) return;
            this.showMessage('Settings could not be loaded. Use Reload to try again.', 'sm-warn');
            return;
        }
        this.showMessage('');
        this.render();
        const request = ++this.requestId;
        this.hint('Loading robots…');
        try {
            const result = normalizeAiCatalog(await this.callMonitor(TOOLS.aiModelsList, {}));
            if (request !== this.requestId) return;
            this.robots = result.robots;
            this.renderRobots(this.settings.aiRobotId);
            this.renderAgents(this.settings.aiCodingAgent);
            if (!this.settings.aiRobotId) {
                this.hint(result.unavailable ? 'Robots are unavailable. Reload to try again.'
                    : this.robots.length ? '' : 'No robots are available. Add a robot in RoboTeam and reload.');
                return;
            }
            await this.loadModels(this.settings.aiModel);
        } catch {
            if (request === this.requestId) this.hint('Robots are unavailable. Reload to try again.');
        }
    }

    hint(message) {
        if (this.modelHint) {
            this.modelHint.textContent = message;
            this.modelHint.hidden = !message;
        }
    }

    async loadModels(saved = '') {
        const request = ++this.requestId;
        const robotId = this.robot?.value;
        const codingAgent = this.codingAgent?.value;
        this.renderModels([], saved);
        if (!robotId || !codingAgent) {
            this.hint(robotId ? 'Choose a coding agent to list its models.' : '');
            return;
        }
        this.hint('Loading models…');
        try {
            const { models, unavailable } = normalizeAiCatalog(await this.callMonitor(TOOLS.aiModelsList, { robotId, codingAgent }));
            if (request !== this.requestId) return;
            this.renderModels(models, saved);
            if (unavailable === 'login-required') this.hint('Sign in to the coding agent on this robot, then reload.');
            else if (unavailable) this.hint('Models are unavailable. Check the robot login and reload.');
            else if (saved && !models.some(item => item.id === saved)) this.hint('The saved model is unavailable. Choose another model or turn AI off.');
            else if (!models.length) this.hint('No models are available. Check the robot login and reload.');
            else this.hint('');
        } catch {
            if (request === this.requestId) this.hint('Models are unavailable. Reload to try again.');
        }
    }

    renderRobots(selected) {
        choices(this.robot, 'Off', this.robots.map(({ id, name }) => ({ id, label: name })), selected);
    }

    renderAgents(selected) {
        if (!this.codingAgent) return;
        const agents = this.robots.find(robot => robot.id === this.robot?.value)?.codingAgents || [];
        this.codingAgent.disabled = !agents.length;
        choices(this.codingAgent, 'Choose a coding agent', agents.map(id => ({ id, label: id === 'claude' ? 'Claude Code' : 'Pi' })), selected);
    }

    renderModels(models, selected) {
        if (!this.model) return;
        this.model.disabled = !models.length;
        choices(this.model, 'Choose a model', models.map(({ id, label }) => ({
            id, label: label && label !== id ? `${label} (${id})` : id,
        })), selected);
    }

    render() {
        const settings = this.settings;
        if (!settings) return;
        this.robots = [];
        this.renderRobots(settings.aiRobotId);
        this.renderAgents(settings.aiCodingAgent);
        this.renderModels([], settings.aiModel);
        // The monitor keeps the window in hours and accepts a minute; the page shows minutes so that a short window can be set.
        if (this.learning) this.learning.value = settings.learningWindowHours === null ? '' : String(Math.max(1, Math.round(settings.learningWindowHours * 60)));
        if (this.knownBad) this.knownBad.value = settings.knownBad.join('\n');
        this.renderRetention();
        this.renderResources();
        this.renderPrivateHome();
    }

    renderResources() {
        if (!this.resourceSection || !this.resourceAlerts) return;
        const alerts = this.settings.resourceAlerts;
        this.resourceSection.hidden = !alerts;
        this.resourceInputs.clear();
        if (!alerts) return;
        const headings = ['Alert', 'Threshold', 'Duration', 'Severity', 'Coverage'];
        const header = el('div', { className: 'sm-resource-row sm-resource-header', attrs: { 'aria-hidden': 'true' } },
            headings.map(text => el('span', { text })));
        const rows = [];
        for (const [key, { label, unit, min = 0.01, max = 1_000_000_000 }] of Object.entries(RESOURCE_FIELDS)) {
            const value = alerts[key];
            if (!value) continue;
            const enabled = el('input', { type: 'checkbox', checked: value.enabled === true });
            const threshold = el('input', {
                className: 'form-input', type: 'number', value: String(value.threshold),
                attrs: { min, max, step: key === 'runtime' ? '1' : 'any', 'aria-label': `${label} threshold (${unit})` },
            });
            const severity = el('select', { className: 'form-input', attrs: { 'aria-label': `${label} severity` } },
                el('option', { value: 'medium', text: 'Medium' }), el('option', { value: 'high', text: 'High' }));
            severity.value = value.severity;
            const sustain = Object.hasOwn(value, 'sustainSeconds') ? el('input', {
                className: 'form-input', type: 'number', value: String(value.sustainSeconds),
                attrs: { min: 0, max: 86400, step: 1, 'aria-label': `${label} duration in seconds` },
            }) : null;
            this.resourceInputs.set(key, { enabled, threshold, severity, sustain });
            const coverage = this.settings.resourceCoverage;
            const state = ['unavailable', 'partial', 'waiting'].find(name => coverage[name]?.includes(key));
            const status = { partial: 'Partial data', unavailable: 'Unavailable', waiting: 'Waiting for samples' }[state];
            const badge = el('span', { className: state && state !== 'waiting' ? 'sm-warn' : 'sm-hint',
                text: status || (value.enabled ? 'Monitoring' : 'Off') });
            enabled.addEventListener('change', () => {
                badge.textContent = enabled.checked !== value.enabled ? 'Unsaved' : status || (value.enabled ? 'Monitoring' : 'Off');
            });
            rows.push(el('div', { className: 'sm-resource-row' },
                el('label', { className: 'sm-check' }, enabled, label),
                resourceField('Threshold', threshold, unit),
                sustain ? resourceField('Duration', sustain, 'seconds') : resourceField('Duration', el('span', { className: 'sm-hint', text: 'At threshold' })),
                resourceField('Severity', severity), resourceField('Coverage', badge)));
        }
        clear(this.resourceAlerts, header, rows);
    }

    renderRetention() {
        if (!this.retention) return;
        this.retentionInputs.clear();
        clear(this.retention, Object.entries(this.settings.retention).map(([key, value]) => {
            const input = el('input', { className: 'form-input', type: 'number', value: String(value), attrs: { min: '1', max: String(RETENTION_MAX_DAYS), step: '1' } });
            this.retentionInputs.set(key, input);
            return el('label', {}, retentionLabel(displaySafe(key, 64)), input);
        }));
    }

    renderPrivateHome() {
        if (!this.privateHome) return;
        this.privateHomeInputs.clear();
        clear(this.privateHome, this.agents.length ? this.agents.map(({ agent, scan }) => {
            const input = el('input', { type: 'checkbox', checked: scan });
            this.privateHomeInputs.set(agent, input);
            return el('label', { className: 'sm-check' }, input, agentDisplayName(agent));
        }) : el('p', { className: 'sm-hint', text: 'No agents are known yet.' }));
    }

    // Reads and validates the form. Returns the settings to send, or null after showing the first problem.
    read() {
        const learning = parsePositiveInteger(this.learning?.value, 'The learning window (minutes)', { min: 1, max: 24 * 30 * 60 });
        if (!learning.ok) return this.reject(learning.message);
        const knownBad = parseFingerprints(this.knownBad?.value);
        if (!knownBad.ok) return this.reject(knownBad.message);
        const retention = {};
        for (const [key, input] of this.retentionInputs) {
            const parsed = parsePositiveInteger(input.value, retentionLabel(key), { max: RETENTION_MAX_DAYS });
            if (!parsed.ok) return this.reject(parsed.message);
            retention[key] = parsed.value;
        }
        if (this.robot?.value && (!this.codingAgent?.value || !this.model?.value)) return this.reject('Choose a coding agent and model, or turn the AI off.');
        const resourceAlerts = this.settings.resourceAlerts ? {} : null;
        for (const [key, inputs] of this.resourceInputs || []) {
            const threshold = Number(inputs.threshold.value);
            const { label, min = 0.01, max = 1_000_000_000 } = RESOURCE_FIELDS[key];
            if (!Number.isFinite(threshold) || threshold < min || threshold > max || (key === 'runtime' && !Number.isInteger(threshold))) {
                return this.reject(`Enter a ${label.toLowerCase()} threshold between ${min} and ${max}${key === 'runtime' ? ' in whole minutes' : ''}.`);
            }
            const sustainSeconds = inputs.sustain ? Number(inputs.sustain.value) : null;
            if (inputs.sustain && (!inputs.sustain.value.trim() || !Number.isInteger(sustainSeconds) || sustainSeconds < 0 || sustainSeconds > 86400)) {
                return this.reject(`Enter a duration from 0 to 86400 whole seconds for ${label.toLowerCase()}.`);
            }
            resourceAlerts[key] = { enabled: inputs.enabled.checked, threshold, severity: inputs.severity.value };
            if (inputs.sustain) resourceAlerts[key].sustainSeconds = sustainSeconds;
        }
        return {
            ...this.settings,
            resourceAlerts,
            aiRobotId: this.robot?.value || '',
            aiCodingAgent: this.robot?.value ? this.codingAgent?.value || '' : '',
            aiModel: this.robot?.value ? this.model?.value || '' : '',
            // A window that the form shows rounded to the minute is kept as it is until the administrator changes the number.
            learningWindowHours: Math.round(this.settings.learningWindowHours * 60) === learning.value ? this.settings.learningWindowHours : learning.value / 60,
            retention,
            knownBad: knownBad.value,
        };
    }

    // Only the agents whose choice differs from the list the page was given.
    privateHomeChanges() {
        const changes = {};
        for (const { agent, scan } of this.agents) {
            const input = this.privateHomeInputs.get(agent);
            if (input && (input.checked === true) !== scan) changes[agent] = input.checked === true;
        }
        return changes;
    }

    reject(message) {
        this.showMessage(message, 'sm-warn');
        this.setStatus(message);
        return null;
    }

    async submit() {
        const next = this.read();
        if (!next) return;
        if (this.save) this.save.disabled = true;
        let message;
        const privateHomeChanges = this.privateHomeChanges();
        try {
            const result = await this.callMonitor(TOOLS.settingsUpdate, settingsPatch(next, privateHomeChanges, this.settings));
            const diskChanged = diskScope(next.resourceAlerts) !== diskScope(this.settings.resourceAlerts);
            message = (Object.keys(privateHomeChanges).length || diskChanged) ? policySaveMessage(result.policy, 'Settings saved.') : 'Settings saved.';
            if (result.policy?.error === 'disk_metrics_unavailable') message = 'Settings saved. Disk measurements require an updated Ploinky Router.';
            this.setStatus(message);
        } catch (error) {
            this.showMessage(`Settings were not saved: ${displaySafe(error?.message, 200) || 'the monitor did not answer.'}`, 'sm-warn');
            if (this.save) this.save.disabled = false;
            return;
        }
        if (this.save) this.save.disabled = false;
        // The agents' private-home choices live in the Agents list: reload it before the form is drawn again.
        await this.onSaved();
        await this.load();
        this.showMessage(message, message === 'Settings saved.' ? 'sm-ok' : 'sm-warn');
    }
}
