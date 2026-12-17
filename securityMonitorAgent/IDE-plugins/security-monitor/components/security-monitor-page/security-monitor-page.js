import { callMonitor, disableAgent } from './security-monitor-api.js';
import { SecurityMonitorAgents } from './security-monitor-agents.js';
import { SecurityMonitorFindings } from './security-monitor-findings.js';
import { SecurityMonitorHealth } from './security-monitor-health.js';
import { SecurityMonitorPrograms } from './security-monitor-programs.js';
import { SecurityMonitorSettings } from './security-monitor-settings.js';

export class SecurityMonitorPage {
    constructor(element, invalidate) {
        this.element = element;
        this.invalidate = invalidate;
        this.activeTab = 'findings';
        this.unloaded = false;
        this.navigation = 0;
        const setStatus = (message) => this.setStatus(message);
        this.health = new SecurityMonitorHealth(element, { callMonitor });
        this.findings = new SecurityMonitorFindings(element, { callMonitor, disable: disableAgent, setStatus });
        this.agents = new SecurityMonitorAgents(element, { callMonitor, setStatus, onChanged: () => this.agentsChanged(),
            openFinding: async (id) => { const navigation = this.navigation + 1; await this.showTab('findings'); if (!this.unloaded && this.navigation === navigation && this.activeTab === 'findings') await this.findings.openById(id); } });
        this.programs = new SecurityMonitorPrograms(element, { callMonitor, setStatus, onChanged: () => this.agentsChanged() });
        this.settings = new SecurityMonitorSettings(element, {
            callMonitor, setStatus,
            onSaved: async () => { await this.agents.load(); this.settings.setAgents(this.agents.agents); },
        });
        this.invalidate();
    }

    beforeRender() {}

    // DS004: a host that was detached during the render, or a presenter that was already unloaded, starts no timer.
    afterRender() {
        if (!this.element.isConnected || this.unloaded) return;
        this.status = this.element.querySelector('[data-role="status"]');
        const tabs = [...this.element.querySelectorAll('[data-tab]')];
        tabs.forEach((button, index) => {
            button.addEventListener('keydown', (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                // Move focus only. Enter or Space loads the tab, so looking around keeps form edits intact.
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                tabs[next].focus();
            });
        });
        for (const part of [this.health, this.findings, this.agents, this.programs, this.settings]) part.initialize();
        this.health.start();
        void this.showTab('findings');
    }

    afterUnload() {
        this.unloaded = true;
        this.navigation += 1;
        this.health.stop();
        this.findings.deactivate();
    }

    setStatus(message) {
        if (this.status && !this.unloaded) this.status.textContent = message;
    }

    selectTab(_target, tab) {
        void this.showTab(tab);
    }

    reload() {
        void this.showTab(this.activeTab);
    }

    async showTab(tab) {
        this.navigation += 1;
        if (tab !== this.activeTab) this.setStatus('');
        this.activeTab = tab;
        this.element.querySelectorAll('[data-tab]').forEach((button) => {
            const active = button.dataset.tab === tab;
            button.tabIndex = active ? 0 : -1;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
        });
        this.element.querySelectorAll('[data-panel]').forEach((panel) => {
            const active = panel.dataset.panel === tab;
            panel.hidden = !active;
            panel.classList.toggle('active', active);
        });
        this.findings.deactivate();
        if (tab === 'findings') await this.findings.activate();
        if (tab === 'agents') await this.agents.load();
        if (tab === 'programs') {
            if (!this.agents.agents.length) await this.agents.load();
            this.agentsChanged();
            await this.programs.load();
        }
        if (tab === 'settings') {
            if (!this.agents.agents.length) await this.agents.load();
            this.settings.setAgents(this.agents.agents);
            await this.settings.load();
        }
    }

    // The agent list feeds the Programs selector and the Settings per-agent switches.
    agentsChanged() {
        this.programs.setAgents(this.agents.agents);
        this.settings.setAgents(this.agents.agents);
        void this.health.refresh();
    }
}
