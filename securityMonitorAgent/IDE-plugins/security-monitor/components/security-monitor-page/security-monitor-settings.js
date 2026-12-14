import { TOOLS, normalizeAiModels, normalizeSettings, policySaveMessage, retentionLabel, settingsPatch } from './security-monitor-contract.js';
import { clear, el } from './security-monitor-dom.js';
import { RETENTION_MAX_DAYS, agentDisplayName, displaySafe, parseFingerprints, parsePositiveInteger } from './security-monitor-model.js';

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

// Settings tab. The AI model list is whatever the tool loaded when it answered; "Off" is always the first choice.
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
        this.modelsUnavailable = false;
    }

    initialize() {
        this.model = role(this.root, 'settings-ai-model');
        this.modelHint = role(this.root, 'settings-ai-hint');
        this.learning = role(this.root, 'settings-learning-minutes');
        this.retention = role(this.root, 'settings-retention');
        this.knownBad = role(this.root, 'settings-known-bad');
        this.privateHome = role(this.root, 'settings-private-home');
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
        try {
            this.settings = normalizeSettings(await this.callMonitor(TOOLS.settingsGet, {}));
        } catch {
            this.showMessage('Settings could not be loaded. Use Reload to try again.', 'sm-warn');
            return;
        }
        this.showMessage('');
        this.render();
        await this.loadModels();
    }

    // The model list comes from its own tool, asked each time the tab opens: the gateway may not have been ready before.
    // The settings are drawn first, so a slow or absent gateway never holds them back.
    async loadModels() {
        const settings = this.settings;
        try {
            const { models } = normalizeAiModels(await this.callMonitor(TOOLS.aiModelsList, {}));
            if (models) settings.aiModels = models;
            this.modelsUnavailable = models === null && settings.aiModels.length === 0;
        } catch {
            this.modelsUnavailable = true;
        }
        if (this.settings === settings) this.renderModel({ keepChoice: true });
    }

    // `keepChoice`: a redraw for a list that arrived late keeps what the administrator has chosen in the meantime; a draw of
    // freshly loaded settings shows the stored model.
    renderModel({ keepChoice = false } = {}) {
        const settings = this.settings;
        if (!settings) return;
        if (this.model) {
            const chosen = keepChoice ? this.model.value : settings.aiModel;
            const models = chosen && !settings.aiModels.includes(chosen) ? [chosen, ...settings.aiModels] : settings.aiModels;
            clear(this.model, el('option', { value: '', text: 'Off: no AI opinion until a model is chosen' }), models.map((model) => el('option', { value: model, text: model })));
            this.model.value = chosen;
        }
        if (this.modelHint) {
            this.modelHint.textContent = settings.aiModels.length
                ? 'The model is called through the Soul Gateway with its provider-qualified name. The AI can raise a finding or explain it; it never lowers or closes one.'
                : this.modelsUnavailable
                    ? 'The model list could not be loaded from the gateway. Use Reload to try again. The AI stays off until a model is chosen.'
                    : 'The gateway listed no models. The AI stays off until a model is available and chosen.';
        }
    }

    render() {
        const settings = this.settings;
        if (!settings) return;
        this.renderModel();
        // The monitor keeps the window in hours and accepts a minute; the page shows minutes so that a short window can be set.
        if (this.learning) this.learning.value = settings.learningWindowHours === null ? '' : String(Math.max(1, Math.round(settings.learningWindowHours * 60)));
        if (this.knownBad) this.knownBad.value = settings.knownBad.join('\n');
        this.renderRetention();
        this.renderPrivateHome();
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
        return {
            ...this.settings,
            aiModel: this.model?.value || '',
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
            message = Object.keys(privateHomeChanges).length ? policySaveMessage(result.policy, 'Settings saved.') : 'Settings saved.';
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
