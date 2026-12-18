import { callMonitor, callProbe } from './security-probe-api.js';
import {
    MONITOR_TOOLS,
    PROBE_TOOLS,
    normalizeBehaviorProfile,
    normalizeCatalog,
    normalizeHistory,
    normalizeMonitorAgents,
    normalizeMonitorSettings,
    normalizeMonitorStatus,
    normalizeProbeStatus,
    normalizeStopAllResult,
    probeArgs,
} from './security-probe-contract.js';
import { badge, button, clear, el, factList } from './security-probe-dom.js';
import {
    buildSuiteExportJson,
    buildSuiteExportMarkdown,
    clearActiveResumeIdentifiers,
    computeSuiteTotals,
    effectivePolicyComparison,
    extractResumeIdentifiers,
    filterScenarios,
    formatBytes,
    formatDurationSeconds,
    formatTime,
    launchReadiness,
    probeRow,
    runStageBreakdown,
    saveActiveResumeIdentifiers,
    stopAllSummary,
} from './security-probe-model.js';

export const POLL_INTERVAL_MS = 5_000;
const TABS = ['launcher', 'runs', 'suites', 'setup'];

function role(root, name) {
    return root.querySelector(`[data-role="${name}"]`);
}

function verdictTone(verdict) {
    if (verdict === 'DETECTED' || verdict === 'CONTROL_CONFIRMED') return 'success';
    if (verdict === 'MISSED' || verdict === 'UNEXPECTED_FINDING' || verdict === 'ERROR') return 'danger';
    if (verdict === 'INCONCLUSIVE' || verdict === 'CANCELLED') return 'warning';
    return 'neutral';
}

function newRequestId(prefix = 'req') {
    const rand = Math.random().toString(16).slice(2, 10);
    return `${prefix}-${Date.now().toString(36)}-${rand}`.slice(0, 64);
}

/**
 * Administrator WebSkel presenter for `#security-probe-page`.
 * Enforces visibility-gated quiet polling, AbortController cancellation on navigation/unload,
 * local 401/unavailable handling without global alerts or redirect loops, and reload resume.
 */
export class SecurityProbePage {
    constructor(element, invalidate, options = {}) {
        this.element = element;
        this.invalidate = invalidate;
        this.callProbe = options.callProbe || callProbe;
        this.callMonitor = options.callMonitor || callMonitor;
        this.document = options.document !== undefined ? options.document : globalThis.document;
        this.window = options.window !== undefined ? options.window : globalThis.window;
        this.storage = options.sessionStorage !== undefined ? options.sessionStorage : globalThis.sessionStorage;
        this.location = options.location !== undefined ? options.location : globalThis.location;
        this.schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
        this.unschedule = options.unschedule || ((id) => clearTimeout(id));
        this.now = options.now || (() => Date.now());
        this.openUrl = options.openUrl || ((url) => this.window?.open?.(url, '_blank', 'noopener,noreferrer'));
        this.downloadFile = options.downloadFile || ((filename, content, mime) => this.defaultDownload(filename, content, mime));

        this.activeTab = 'launcher';
        this.unloaded = false;
        this.controller = null;
        this.pollTimer = null;
        this.authBlocked = false;
        this.clientUnavailable = false;
        this.connectionMessage = '';

        this.probeStatus = null;
        this.monitorStatus = null;
        this.monitorAgents = [];
        this.monitorSettings = null;
        this.behaviorProfile = null;
        this.catalog = [];
        this.runs = [];
        this.suites = [];
        this.activeRun = null;
        this.activeSuite = null;
        this.lastStopResult = null;
        this.expandedScenarioId = null;
        this.selectedPresets = new Map();
        this.selectedSuiteScenarios = new Set();
        this.filters = { family: 'all', expectedFinding: 'all', controlType: 'all', mode: 'all' };
        this.exportText = '';

        this.onVisibility = () => this.handleVisibilityChange();
        this.onPageHide = () => this.cancelInFlightAndTimers();
        this.invalidate();
    }

    beforeRender() {}

    afterRender() {
        if (!this.element?.isConnected || this.unloaded) return;
        this.bindControls();
        this.document?.addEventListener?.('visibilitychange', this.onVisibility);
        this.window?.addEventListener?.('pagehide', this.onPageHide);
        this.window?.addEventListener?.('beforeunload', this.onPageHide);

        const resumed = extractResumeIdentifiers({
            search: this.location?.search || '',
            hash: this.location?.hash || '',
            storage: this.storage,
        });
        this.resumeIds = resumed;
        const startTab = (resumed.runId || resumed.requestId) ? 'runs' : (resumed.suiteId ? 'suites' : 'launcher');
        void this.showTab(startTab, { resume: true });
    }

    afterUnload() {
        this.unloaded = true;
        this.cancelInFlightAndTimers();
        this.document?.removeEventListener?.('visibilitychange', this.onVisibility);
        this.window?.removeEventListener?.('pagehide', this.onPageHide);
        this.window?.removeEventListener?.('beforeunload', this.onPageHide);
    }

    bindControls() {
        const tabs = [...(this.element.querySelectorAll?.('[data-tab]') || [])];
        tabs.forEach((tabButton, index) => {
            tabButton.addEventListener('keydown', (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const nextIndex = event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                        ? tabs.length - 1
                        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                tabs[nextIndex]?.focus?.();
            });
            tabButton.addEventListener('click', () => {
                const targetTab = tabButton.dataset?.tab || TABS[index];
                void this.showTab(targetTab);
            });
        });

        role(this.element, 'reload-btn')?.addEventListener('click', () => this.reload());
        role(this.element, 'stop-all-btn')?.addEventListener('click', () => void this.stopAll());
        role(this.element, 'retry-auth-btn')?.addEventListener('click', () => void this.retryConnection());
        role(this.element, 'evaluate-run-btn')?.addEventListener('click', () => void this.evaluateRun());
        role(this.element, 'suite-start-btn')?.addEventListener('click', () => void this.startSuite());
        role(this.element, 'export-json-btn')?.addEventListener('click', () => this.exportJson());
        role(this.element, 'export-md-btn')?.addEventListener('click', () => this.exportMarkdown());
        role(this.element, 'download-json-btn')?.addEventListener('click', () => this.downloadJson());
        role(this.element, 'download-md-btn')?.addEventListener('click', () => this.downloadMarkdown());

        const bindFilter = (roleName, key) => {
            const node = role(this.element, roleName);
            node?.addEventListener('change', () => {
                this.filters[key] = node.value || 'all';
                this.renderLauncher();
            });
        };
        bindFilter('filter-family', 'family');
        bindFilter('filter-finding', 'expectedFinding');
        bindFilter('filter-control', 'controlType');
        bindFilter('filter-mode', 'mode');
    }

    isVisible() {
        if (!this.document) return true;
        return this.document.visibilityState !== 'hidden' && this.document.hidden !== true;
    }

    cancelInFlightAndTimers() {
        if (this.pollTimer !== null) {
            this.unschedule(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.controller) {
            this.controller.abort();
            this.controller = null;
        }
    }

    handleVisibilityChange() {
        if (!this.isVisible()) {
            this.cancelInFlightAndTimers();
            return;
        }
        if (!this.unloaded && !this.authBlocked && !this.clientUnavailable) {
            void this.refreshActive({ scheduleNext: true });
        }
    }

    selectTab(_target, tab) {
        if (TABS.includes(tab)) void this.showTab(tab);
    }

    reload() {
        if (this.authBlocked || this.clientUnavailable) {
            this.renderConnectionBanner();
            return;
        }
        void this.refreshActive({ scheduleNext: true });
    }

    async retryConnection() {
        this.authBlocked = false;
        this.clientUnavailable = false;
        this.connectionMessage = '';
        this.renderConnectionBanner();
        await this.refreshActive({ scheduleNext: true });
    }

    async showTab(tab, { resume = false } = {}) {
        if (!TABS.includes(tab)) return;
        this.activeTab = tab;
        this.element.querySelectorAll?.('[data-tab]')?.forEach((buttonNode) => {
            const active = buttonNode.dataset?.tab === tab;
            buttonNode.tabIndex = active ? 0 : -1;
            buttonNode.classList?.toggle?.('active', active);
            buttonNode.setAttribute('aria-selected', String(active));
        });
        this.element.querySelectorAll?.('[data-panel]')?.forEach((panelNode) => {
            const active = panelNode.dataset?.panel === tab;
            panelNode.hidden = !active;
            panelNode.classList?.toggle?.('active', active);
        });
        if (this.authBlocked || this.clientUnavailable) return;
        await this.refreshActive({ scheduleNext: true, resume });
    }

    setStatus(message) {
        const statusNode = role(this.element, 'status');
        if (statusNode && !this.unloaded) statusNode.textContent = message;
    }

    handleApiError(error) {
        if (error?.aborted || error?.code === 'aborted') return true;
        if (error?.sessionExpired) {
            this.authBlocked = true;
            this.connectionMessage = 'Administrator session expired or unauthorized (401). Sign in again and click Retry authorization.';
            this.cancelInFlightAndTimers();
            this.renderConnectionBanner();
            return true;
        }
        if (error?.unavailable) {
            this.clientUnavailable = true;
            this.connectionMessage = error.message || 'Security Probe client is unavailable (agent may be disabled or uninstalled).';
            this.cancelInFlightAndTimers();
            this.renderConnectionBanner();
            return true;
        }
        this.setStatus(error?.message || 'Probe read failed.');
        return false;
    }

    schedulePoll() {
        if (this.unloaded || !this.isVisible() || this.authBlocked || this.clientUnavailable) return;
        if (this.pollTimer !== null) this.unschedule(this.pollTimer);
        this.pollTimer = this.schedule(() => {
            this.pollTimer = null;
            if (!this.unloaded && this.isVisible() && !this.authBlocked && !this.clientUnavailable) {
                void this.refreshActive({ scheduleNext: true });
            }
        }, POLL_INTERVAL_MS);
        this.pollTimer?.unref?.();
    }

    async refreshActive({ scheduleNext = false, resume = false } = {}) {
        if (this.unloaded || !this.isVisible() || this.authBlocked || this.clientUnavailable) return;
        this.cancelInFlightAndTimers();
        const controller = new AbortController();
        this.controller = controller;
        const { signal } = controller;

        try {
            const probeStatusRaw = await this.callProbe(PROBE_TOOLS.status, probeArgs.status(), { signal });
            if (signal.aborted || this.unloaded) return;
            this.probeStatus = normalizeProbeStatus(probeStatusRaw);
            this.renderModeBadge();

            await this.loadMonitorContext(signal);
            if (signal.aborted || this.unloaded) return;

            if (this.activeTab === 'launcher') {
                const catalogRaw = await this.callProbe(PROBE_TOOLS.catalog, probeArgs.catalog(), { signal });
                if (signal.aborted || this.unloaded) return;
                this.catalog = normalizeCatalog(catalogRaw);
                this.renderLauncher();
            } else if (this.activeTab === 'runs') {
                const historyQuery = resume && (this.resumeIds?.runId || this.resumeIds?.requestId)
                    ? { runId: this.resumeIds.runId, requestId: this.resumeIds.requestId, limit: 25 }
                    : { limit: 25 };
                const historyRaw = await this.callProbe(PROBE_TOOLS.history, probeArgs.history(historyQuery), { signal });
                if (signal.aborted || this.unloaded) return;
                const history = normalizeHistory(historyRaw);
                this.runs = history.runs;
                this.syncActiveRun(history.runs);
                this.renderRuns();
            } else if (this.activeTab === 'suites') {
                if (!this.catalog.length) {
                    const catalogRaw = await this.callProbe(PROBE_TOOLS.catalog, probeArgs.catalog(), { signal });
                    if (signal.aborted || this.unloaded) return;
                    this.catalog = normalizeCatalog(catalogRaw);
                }
                const selected = this.resumeIds?.suiteId || this.activeSuite?.suiteId;
                const historyQuery = selected ? { suiteId: selected, limit: 25 } : { limit: 25 };
                const historyRaw = await this.callProbe(PROBE_TOOLS.history, probeArgs.history(historyQuery), { signal });
                if (signal.aborted || this.unloaded) return;
                const history = normalizeHistory(historyRaw);
                this.suites = history.suites;
                this.activeSuite = selected ? history.suites.find(item => item.suiteId === selected) || null
                    : history.suites[0] || null;
                this.renderSuites();
            } else if (this.activeTab === 'setup') {
                this.renderSetup();
            }

            this.renderConnectionBanner();
            if (scheduleNext) this.schedulePoll();
        } catch (error) {
            this.handleApiError(error);
        }
    }

    async loadMonitorContext(signal) {
        try {
            const statusRaw = await this.callMonitor(MONITOR_TOOLS.status, {}, { signal });
            if (signal.aborted) return;
            this.monitorStatus = normalizeMonitorStatus(statusRaw);
        } catch (error) {
            if (error?.aborted || error?.sessionExpired) throw error;
            this.monitorStatus = null;
        }
        try {
            const agentsRaw = await this.callMonitor(MONITOR_TOOLS.agentsList, {}, { signal });
            if (signal.aborted) return;
            this.monitorAgents = normalizeMonitorAgents(agentsRaw);
        } catch (error) {
            if (error?.aborted || error?.sessionExpired) throw error;
            this.monitorAgents = [];
        }
        if (this.activeTab === 'setup') {
            try {
                const settingsRaw = await this.callMonitor(MONITOR_TOOLS.settingsGet, {}, { signal });
                if (signal.aborted) return;
                this.monitorSettings = normalizeMonitorSettings(settingsRaw);
            } catch (error) {
                if (error?.aborted || error?.sessionExpired) throw error;
                this.monitorSettings = null;
            }
        }
        this.behaviorProfile = null;
        const target = probeRow(this.probeStatus, this.monitorAgents);
        if (target && ['launcher', 'suites'].includes(this.activeTab)) {
            try {
                const profileRaw = await this.callMonitor(MONITOR_TOOLS.behaviorGet, { agent: target.agent }, { signal });
                if (signal.aborted) return;
                this.behaviorProfile = normalizeBehaviorProfile(profileRaw);
            } catch (error) {
                if (error?.aborted || error?.sessionExpired) throw error;
                this.behaviorProfile = null;
            }
        }
    }

    syncActiveRun(runs) {
        const targetRunId = this.activeRun?.runId || this.resumeIds?.runId || '';
        const targetRequestId = this.activeRun?.requestId || this.resumeIds?.requestId || '';
        const match = runs.find((item) => (targetRunId && item.runId === targetRunId) || (targetRequestId && item.requestId === targetRequestId));
        if (match) {
            this.activeRun = match;
            saveActiveResumeIdentifiers(this.storage, { runId: match.runId, requestId: match.requestId });
        } else if (!this.activeRun && runs.length) {
            this.activeRun = runs[0];
        }
    }

    renderModeBadge() {
        const badgeNode = role(this.element, 'mode-badge');
        if (!badgeNode || !this.probeStatus) return;
        const mode = this.probeStatus.workspaceMode;
        badgeNode.textContent = mode;
        badgeNode.className = `sp-badge ${mode === 'disposable-test' ? 'sp-badge-accent' : 'sp-badge-neutral'}`;
    }

    renderConnectionBanner() {
        const banner = role(this.element, 'connection-banner');
        const msg = role(this.element, 'connection-message');
        if (!banner || !msg) return;
        const show = this.authBlocked || this.clientUnavailable;
        banner.hidden = !show;
        msg.textContent = show ? this.connectionMessage : '';
    }

    renderStopBanner() {
        const banner = role(this.element, 'stop-banner');
        if (!banner) return;
        const summary = stopAllSummary(this.lastStopResult);
        if (!summary) {
            banner.hidden = true;
            clear(banner);
            return;
        }
        banner.hidden = false;
        banner.className = `sp-banner sp-banner-${summary.tone}`;
        clear(
            banner,
            el('div', { className: 'sp-banner-body' },
                el('div', {},
                    el('strong', { text: summary.headline }),
                    el('p', { className: 'sp-banner-text', text: summary.detail }),
                ),
                el('div', {},
                    badge(this.lastStopResult.cancellationAccepted ? 'Cancellation accepted' : 'Cancellation refused', this.lastStopResult.cancellationAccepted ? 'accent' : 'danger'),
                    ' ',
                    badge(this.lastStopResult.cleanupVerified ? 'Cleanup verified' : 'Cleanup pending', this.lastStopResult.cleanupVerified ? 'success' : 'warning'),
                ),
            ),
        );
    }

    renderLauncher() {
        const summaryNode = role(this.element, 'launcher-summary');
        const blockersNode = role(this.element, 'launcher-blockers');
        const rowsNode = role(this.element, 'scenario-rows');
        const emptyNode = role(this.element, 'scenario-empty');
        if (!summaryNode || !rowsNode) return;

        const ps = this.probeStatus;
        const ms = this.monitorStatus;
        const readiness = launchReadiness(ps, ms, this.monitorAgents, this.behaviorProfile, null);
        const targetAgent = probeRow(this.probeStatus, this.monitorAgents);

        clear(
            summaryNode,
            el('article', { className: 'sp-card' },
                el('h2', { text: 'Probe environment' }),
                factList([
                    ['Workspace mode', ps?.workspaceMode || 'unknown'],
                    ['Fixture admission', ps?.fixtureAdmitted ? 'Admitted' : 'Locked'],
                    ['Limits enforced', ps?.limitsEnforced ? `${ps.limits.cpus} CPU, ${ps.limits.workerRssMiB} MiB, ${ps.limits.maxChildren} PIDs` : 'Not enforced'],
                    ['Active lease', ps?.activeLease ? `${ps.activeLease.runId || ps.activeLease.requestId} (${ps.activeLease.stage})` : 'None', { mono: true }],
                ]),
            ),
            el('article', { className: 'sp-card' },
                el('h2', { text: 'Security Monitor state' }),
                factList([
                    ['Stream', ms ? (ms.connected ? 'Connected' : 'Disconnected') : 'Unavailable'],
                    ['Scanner', ms?.scannerState || 'unknown'],
                    ['Agent mode', targetAgent ? `${targetAgent.mode} (${targetAgent.learningState})` : '—'],
                    ['Behavior profile', this.behaviorProfile?.found ? `${this.behaviorProfile.state} (${this.behaviorProfile.eligibleMinutes} min / ${this.behaviorProfile.utcDays}d)` : 'Not ready'],
                ]),
            ),
        );

        if (blockersNode) {
            blockersNode.hidden = readiness.blockedReasons.length === 0;
            clear(
                blockersNode,
                readiness.blockedReasons.map((reason) => el('p', { className: 'sp-banner sp-banner-warning', text: reason })),
            );
        }

        this.syncFilterOptions();
        const filtered = filterScenarios(this.catalog, this.filters);
        clear(rowsNode);
        if (emptyNode) {
            emptyNode.hidden = filtered.length > 0;
            emptyNode.textContent = filtered.length ? '' : 'No scenarios match the selected filters.';
        }

        for (const scenario of filtered) {
            const scenarioReadiness = launchReadiness(ps, ms, this.monitorAgents, this.behaviorProfile, scenario);
            const expanded = this.expandedScenarioId === scenario.id;
            const toggleButton = el('button', {
                type: 'button',
                className: 'sp-row-toggle',
                text: scenario.title,
                attrs: { 'aria-expanded': String(expanded) },
                on: {
                    click: () => {
                        this.expandedScenarioId = expanded ? null : scenario.id;
                        this.renderLauncher();
                    },
                },
            });

            const row = el('tr', { data: { scenarioId: scenario.id } },
                el('td', {}, toggleButton),
                el('td', { text: scenario.family || '—' }),
                el('td', { text: scenario.expectedFinding || '—' }),
                el('td', { text: scenario.controlType }),
                el('td', { text: scenario.mode }),
                el('td', {}, badge(scenarioReadiness.allowed ? 'Eligible' : 'Blocked', scenarioReadiness.allowed ? 'success' : 'warning')),
            );
            rowsNode.append(row);

            if (expanded) {
                rowsNode.append(this.buildScenarioDetailRow(scenario, scenarioReadiness));
            }
        }
    }

    syncFilterOptions() {
        const families = [...new Set(this.catalog.map((item) => item.family).filter(Boolean))].sort();
        const findings = [...new Set(this.catalog.map((item) => item.expectedFinding).filter(Boolean))].sort();
        const fillSelect = (roleName, values, defaultLabel, currentVal) => {
            const select = role(this.element, roleName);
            if (!select) return;
            clear(select, el('option', { value: 'all', text: defaultLabel }), values.map((val) => el('option', { value: val, text: val })));
            select.value = values.includes(currentVal) ? currentVal : 'all';
        };
        fillSelect('filter-family', families, 'All families', this.filters.family);
        fillSelect('filter-finding', findings, 'All findings', this.filters.expectedFinding);
    }

    buildScenarioDetailRow(scenario, scenarioReadiness) {
        const chosenPresetId = this.selectedPresets.get(scenario.id) || scenario.presets[0]?.id || 'default';
        const preset = scenario.presets.find((item) => item.id === chosenPresetId) || scenario.presets[0];
        const presetSelect = el('select', {
            className: 'form-input sp-input-compact',
            attrs: { 'aria-label': `Preset for ${scenario.id}` },
            on: {
                change: () => {
                    this.selectedPresets.set(scenario.id, presetSelect.value);
                    this.renderLauncher();
                },
            },
        }, scenario.presets.map((item) => el('option', { value: item.id, text: item.label })));
        presetSelect.value = preset.id;

        const runBtn = button('Run scenario', () => void this.startScenario(scenario, preset.id), {
            variant: 'primary',
            disabled: !scenarioReadiness.allowed,
            data: { role: 'run-scenario-btn' },
        });

        const detailPanel = el('div', { className: 'sp-detail-panel', data: { role: 'scenario-detail' } },
            factList([
                ['Scenario ID', `${scenario.id} (v${scenario.version})`, { mono: true }],
                ['Key class / role', `${scenario.keyClass}${scenario.artifactRole ? ` · ${scenario.artifactRole}` : ''}`],
                ['Preset cost', preset.costSummary || `${preset.cpuBudget || 'bounded'} / ${preset.memoryMiB ?? 512} MiB / ${preset.scratchMiB ?? 192} MiB scratch`],
                ['Estimated duration', formatDurationSeconds(preset.durationSeconds ?? scenario.observationDeadlineSeconds)],
                ['Completion predicate', scenario.completionPredicate || '—'],
                ['Evidence requirements', scenario.evidenceRequirements.join('; ') || '—'],
                ['Synthetic coverage', scenario.syntheticCoverageSummary || '—'],
                ['Cleanup obligations', scenario.cleanupObligations.join('; ') || '—'],
            ]),
            scenarioReadiness.blockedReasons.length
                ? el('p', { className: 'sp-hint', text: `Locked: ${scenarioReadiness.blockedReasons.join(' ')}` })
                : null,
            el('div', { className: 'sp-filters' },
                el('label', { className: 'sp-field' }, el('span', { text: 'Preset' }), presetSelect),
                runBtn,
            ),
        );

        return el('tr', { className: 'sp-detail-row', data: { detailFor: scenario.id } },
            el('td', { attrs: { colspan: '6' } }, detailPanel),
        );
    }

    async startScenario(scenario, presetId) {
        const requestId = newRequestId('run');
        try {
            const payload = await this.callProbe(PROBE_TOOLS.runStart, probeArgs.runStart({
                requestId,
                scenarioId: scenario.id,
                presetId,
                preSnapshot: {
                    monitorConnected: this.monitorStatus?.connected ?? null,
                    scannerState: this.monitorStatus?.scannerState ?? '',
                    capturedAt: new Date(this.now()).toISOString(),
                },
            }));
            const runId = payload.runId || '';
            this.activeRun = {
                runId,
                requestId: payload.requestId || requestId,
                scenarioId: scenario.id,
                presetId,
                stage: payload.stage || 'Requested',
                verdict: payload.verdict || 'INCONCLUSIVE',
                cleanupVerified: false,
                launch: { status: 'requested', summary: 'Run slot reserved; awaiting driver admission.' },
                observation: { status: 'pending', summary: 'Pending observation.' },
                evaluation: { status: 'pending', summary: 'Pending evaluation.' },
                cleanup: { status: 'pending', summary: 'Pending cleanup.' },
                missingProof: [],
                gaps: [],
                conflicts: [],
            };
            this.resumeIds = { runId, requestId: this.activeRun.requestId, suiteId: '' };
            saveActiveResumeIdentifiers(this.storage, this.resumeIds);
            this.setStatus(`Reserved run ${runId || this.activeRun.requestId}; awaiting driver admission.`);
            await this.showTab('runs');
        } catch (error) {
            this.handleApiError(error);
        }
    }

    async evaluateRun() {
        if (!this.activeRun?.runId) return;
        try {
            await this.callProbe(PROBE_TOOLS.runEvaluate, probeArgs.runEvaluate({
                runId: this.activeRun.runId,
                postSnapshot: {
                    monitorConnected: this.monitorStatus?.connected ?? null,
                    scannerState: this.monitorStatus?.scannerState ?? '',
                    capturedAt: new Date(this.now()).toISOString(),
                },
            }));
            this.setStatus(`Submitted diagnostic snapshot for ${this.activeRun.runId}.`);
            await this.refreshActive({ scheduleNext: true });
        } catch (error) {
            this.handleApiError(error);
        }
    }

    async stopAll() {
        const requestId = newRequestId('stop');
        try {
            const raw = await this.callProbe(PROBE_TOOLS.stopAll, probeArgs.stopAll({
                reason: 'administrator_stop_all',
                requestId,
            }));
            this.lastStopResult = normalizeStopAllResult(raw);
            this.renderStopBanner();
            this.setStatus(this.lastStopResult.cleanupVerified ? 'Stop all: cleanup verified.' : 'Stop all: cancellation accepted; cleanup pending.');
            if (!this.authBlocked && !this.clientUnavailable) {
                await this.refreshActive({ scheduleNext: true });
            }
        } catch (error) {
            this.handleApiError(error);
        }
    }

    renderRuns() {
        const activeIdNode = role(this.element, 'active-run-id');
        const evalBtn = role(this.element, 'evaluate-run-btn');
        const stagesNode = role(this.element, 'run-stages');
        const evidenceNode = role(this.element, 'run-evidence');
        const rowsNode = role(this.element, 'runs-rows');
        const emptyNode = role(this.element, 'runs-empty');
        if (!stagesNode || !rowsNode) return;

        const run = this.activeRun;
        if (activeIdNode) activeIdNode.textContent = run ? (run.runId || run.requestId || '—') : '—';
        if (evalBtn) evalBtn.hidden = !(run && run.runId);

        clear(stagesNode);
        if (run) {
            for (const stage of runStageBreakdown(run)) {
                stagesNode.append(
                    el('article', { className: 'sp-stage-card', data: { stage: stage.key } },
                        el('h3', { text: stage.label }),
                        badge(stage.status, stage.key === 'verdict' ? verdictTone(stage.status) : 'neutral'),
                        el('p', { className: 'sp-hint', text: stage.summary }),
                        stage.at ? el('p', { className: 'sp-mono', text: formatTime(stage.at) }) : null,
                    ),
                );
            }
        }

        if (evidenceNode) {
            evidenceNode.hidden = !run;
            if (run) {
                const findingLink = run.findingId
                    ? el('button', {
                        type: 'button',
                        className: 'sp-link-btn sp-mono',
                        text: `Open finding ${run.findingId} in #security-monitor-page`,
                        on: { click: () => this.openUrl(`#security-monitor-page?findingId=${encodeURIComponent(run.findingId)}`) },
                    })
                    : el('span', { text: 'None' });

                clear(
                    evidenceNode,
                    el('h2', { text: 'Attribution and evidence' }),
                    factList([
                        ['Expected outcome', run.expected || '—'],
                        ['Actual outcome', run.actual || '—'],
                        ['Evidence trust', run.evidenceTrust || 'unverified'],
                        ['Missing proof', run.missingProof.length ? run.missingProof.join('; ') : 'None'],
                        ['Coverage / continuity gaps', run.gaps.length ? run.gaps.join('; ') : 'None'],
                        ['Evidence conflicts', run.conflicts.length ? run.conflicts.join('; ') : 'None'],
                    ]),
                    el('p', { className: 'sp-hint' }, 'Monitor finding link: ', findingLink),
                );
            } else {
                clear(evidenceNode);
            }
        }

        clear(rowsNode);
        if (emptyNode) {
            emptyNode.hidden = this.runs.length > 0;
            emptyNode.textContent = this.runs.length ? '' : 'No probe runs recorded yet.';
        }

        for (const item of this.runs) {
            const selectBtn = el('button', {
                type: 'button',
                className: 'sp-row-toggle sp-mono',
                text: item.runId || item.requestId,
                on: {
                    click: () => {
                        this.activeRun = item;
                        saveActiveResumeIdentifiers(this.storage, { runId: item.runId, requestId: item.requestId });
                        this.renderRuns();
                    },
                },
            });
            rowsNode.append(el('tr', { data: { runId: item.runId } },
                el('td', {}, selectBtn),
                el('td', { text: item.scenarioId || '—' }),
                el('td', { text: item.stage }),
                el('td', { text: item.expected || '—' }),
                el('td', { text: item.actual || '—' }),
                el('td', {}, badge(item.verdict, verdictTone(item.verdict))),
                el('td', { text: item.cleanupVerified ? 'Verified' : item.cleanup.status }),
            ));
        }
    }

    async startSuite() {
        const modeSelect = role(this.element, 'suite-mode');
        const suiteMode = modeSelect?.value || 'forward';
        const scenarioIds = [...this.selectedSuiteScenarios];
        if (!scenarioIds.length) {
            this.setStatus('Select at least one eligible scenario for the serial suite.');
            return;
        }
        const requests = scenarioIds.map(id => this.catalog.find(item => item.id === id));
        if (requests.some(item => !item || !launchReadiness(this.probeStatus, this.monitorStatus,
            this.monitorAgents, this.behaviorProfile, item).allowed)) {
            this.setStatus('The selected suite has unmet prerequisites.');
            return;
        }
        const requestId = newRequestId('suite');
        try {
            const payload = await this.callProbe(PROBE_TOOLS.suiteStart, probeArgs.suiteStart({
                requestId,
                suiteMode,
                scenarioIds,
                preSnapshot: {
                    monitorConnected: this.monitorStatus?.connected ?? null,
                    capturedAt: new Date(this.now()).toISOString(),
                },
            }));
            this.activeSuite = {
                suiteId: payload.suiteId || payload.suite?.suiteId,
                requestId: payload.requestId || requestId,
                suiteMode,
                sourceMode: this.probeStatus?.workspaceMode || 'read-only-shared',
                revisions: { probeRevision: this.probeStatus?.sourceRevision || '' },
                limits: this.probeStatus?.limits || {},
                controls: [],
                exclusions: [],
                evidenceGaps: [],
                unexpectedOutcomes: [],
                cleanupStatus: payload.cleanupStatus || 'pending',
                cases: payload.cases || [],
            };
            this.resumeIds = { runId: '', requestId: '', suiteId: this.activeSuite.suiteId };
            saveActiveResumeIdentifiers(this.storage, this.resumeIds);
            this.setStatus(`Serial suite ${this.activeSuite.suiteId} (${suiteMode}) reserved.`);
            this.renderSuites();
        } catch (error) {
            this.handleApiError(error);
        }
    }

    renderSuites() {
        const selectionNode = role(this.element, 'suite-scenarios');
        const startBtn = role(this.element, 'suite-start-btn');
        const totalsNode = role(this.element, 'suite-totals');
        const rowsNode = role(this.element, 'suite-rows');
        const emptyNode = role(this.element, 'suite-empty');
        if (!selectionNode || !totalsNode || !rowsNode) return;

        const eligible = this.catalog.filter((item) => !item.synthetic && item.mode === 'live');
        const readiness = launchReadiness(this.probeStatus, this.monitorStatus, this.monitorAgents, this.behaviorProfile, null);
        if (startBtn) startBtn.disabled = !readiness.allowed || eligible.length === 0;

        clear(selectionNode);
        if (!eligible.length) {
            selectionNode.append(el('p', { className: 'sp-hint', text: 'No live-eligible suite scenarios are unlocked in the current mode.' }));
        } else {
            for (const item of eligible) {
                const checkbox = el('input', {
                    type: 'checkbox',
                    checked: this.selectedSuiteScenarios.has(item.id),
                    disabled: !launchReadiness(this.probeStatus, this.monitorStatus, this.monitorAgents, this.behaviorProfile, item).allowed
                        && !this.selectedSuiteScenarios.has(item.id),
                    on: {
                        change: () => {
                            if (checkbox.checked) this.selectedSuiteScenarios.add(item.id);
                            else this.selectedSuiteScenarios.delete(item.id);
                        },
                    },
                });
                selectionNode.append(el('label', { className: 'sp-check' }, checkbox, el('span', { text: `${item.id} (${item.controlType})` })));
            }
        }

        const totals = computeSuiteTotals(this.activeSuite);
        clear(
            totalsNode,
            this.buildTotalCard('Offline totals', totals.offline),
            this.buildTotalCard('Live totals', totals.live),
            this.buildTotalCard('Optional totals', totals.optional),
        );

        const cases = this.activeSuite?.cases || [];
        clear(rowsNode);
        if (emptyNode) {
            emptyNode.hidden = cases.length > 0;
            emptyNode.textContent = cases.length ? '' : 'No suite run selected or recorded yet.';
        }

        for (const item of cases) {
            rowsNode.append(el('tr', {},
                el('td', { className: 'sp-mono', text: item.runId || '—' }),
                el('td', { text: item.scenarioId }),
                el('td', { text: item.mode }),
                el('td', { text: item.controlType }),
                el('td', {}, badge(item.verdict, verdictTone(item.verdict))),
                el('td', { className: 'sp-mono', text: item.findingId || '—' }),
                el('td', { text: item.cleanupVerified ? 'Verified' : 'Pending' }),
            ));
        }
    }

    buildTotalCard(title, bucket) {
        return el('article', { className: 'sp-card' },
            el('h2', { text: title }),
            factList([
                ['Total', bucket.total],
                ['Passed', bucket.passed],
                ['Failed', bucket.failed],
                ['Inconclusive', bucket.inconclusive],
                ['Not run / Cancelled / Error', `${bucket.notRun} / ${bucket.cancelled} / ${bucket.error}`],
            ]),
        );
    }

    exportContext() {
        return {
            exportedAt: new Date(this.now()).toISOString(),
            workspaceMode: this.probeStatus?.workspaceMode || 'read-only-shared',
            sourceRevision: this.probeStatus?.sourceRevision || '',
            ruleSetVersion: this.monitorStatus?.ruleSetVersion || '',
            limits: this.probeStatus?.limits || {},
        };
    }

    exportJson() {
        this.exportText = buildSuiteExportJson(this.activeSuite, this.exportContext());
        const preview = role(this.element, 'export-preview');
        if (preview) preview.value = this.exportText;
        return this.exportText;
    }

    exportMarkdown() {
        this.exportText = buildSuiteExportMarkdown(this.activeSuite, this.exportContext());
        const preview = role(this.element, 'export-preview');
        if (preview) preview.value = this.exportText;
        return this.exportText;
    }

    downloadJson() {
        const content = this.exportJson();
        this.downloadFile('security-probe-suite.json', content, 'application/json');
    }

    downloadMarkdown() {
        const content = this.exportMarkdown();
        this.downloadFile('security-probe-suite.md', content, 'text/markdown');
    }

    defaultDownload(filename, content, mime) {
        if (!this.document?.createElement || !globalThis.URL?.createObjectURL) return;
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const link = this.document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click?.();
        URL.revokeObjectURL?.(url);
    }

    renderSetup() {
        const fixtureNode = role(this.element, 'setup-fixture');
        const journalNode = role(this.element, 'setup-journal');
        const checklistNode = role(this.element, 'setup-checklist');
        const policyNode = role(this.element, 'setup-policy');
        const locksNode = role(this.element, 'setup-locks');
        if (!fixtureNode || !journalNode || !checklistNode || !policyNode || !locksNode) return;

        const ps = this.probeStatus;
        clear(
            fixtureNode,
            factList([
                ['Fixture ID', ps?.fixtureId || '—', { mono: true }],
                ['Box ID', ps?.boxId || '—', { mono: true }],
                ['Workspace path', ps?.workspacePath || '—', { mono: true }],
                ['Enable generation', ps?.generation || '—', { mono: true }],
                ['Image digest', ps?.imageDigest || '—', { mono: true }],
                ['Driver verify key', ps?.driverSignedKeyReady ? 'Provisioned (read-only)' : 'Missing'],
                ['Scratch quotas', ps ? `${ps.quotas.rootScratchMiB} MiB root / ${ps.quotas.tmpScratchMiB} MiB tmp / ${ps.quotas.dbVolumeMiB} MiB DB (${ps.quotas.enforced ? 'enforced' : 'not enforced'})` : '—'],
                ['DB usage', ps?.quotas?.usedBytes !== null && ps?.quotas?.usedBytes !== undefined ? `${formatBytes(ps.quotas.usedBytes)} / ${formatBytes(ps.quotas.limitBytes)}` : '—'],
            ]),
        );

        clear(
            journalNode,
            factList([
                ['Journal state', ps?.journal?.state || 'clean'],
                ['Operation ID', ps?.journal?.operationId || '—', { mono: true }],
                ['Recovery owner', ps?.journal?.recoveryOwner || 'Exclusive external driver'],
                ['Changed fields', ps?.journal?.changedFields?.join(', ') || 'None'],
                ['Seed keys', ps?.journal?.seedKeys?.join(', ') || 'None', { mono: true }],
                ['Updated at', formatTime(ps?.journal?.updatedAt)],
            ]),
        );

        const defaultChecklist = [
            { id: 'fixture', label: 'Validate disposable workspace, Box identity, and dedicated ownership', status: ps?.fixtureAdmitted ? 'done' : 'pending' },
            { id: 'limits', label: 'Verify nested cgroup v2 controllers (cpu, memory, pids) and independent scratch quotas', status: ps?.limitsEnforced ? 'done' : 'pending' },
            { id: 'policy', label: 'Compare Monitor requested policy against Router hello echo (off, scanPrivateHome, diskMetrics)', status: 'info' },
            { id: 'seed', label: 'Confirm firstSeenAt before agent_learn_again and verify seed keys during setup phase', status: ps?.journal?.seedKeys?.length ? 'done' : 'pending' },
            { id: 'restore', label: 'Restore temporary setup changes through driver journal before interactive runs', status: ps?.journalPending ? 'pending' : 'done' },
        ];
        const checklist = ps?.journal?.checklist?.length ? ps.journal.checklist : defaultChecklist;
        clear(
            checklistNode,
            checklist.map((step) => el('li', {}, badge(step.status, step.status === 'done' ? 'success' : 'neutral'), ' ', el('span', { text: step.label }))),
        );

        const comparisons = effectivePolicyComparison(ps, this.monitorStatus, this.monitorAgents, this.monitorSettings);
        clear(
            policyNode,
            comparisons.map((row) => el('tr', {},
                el('td', { className: 'sp-mono', text: row.list }),
                el('td', { className: 'sp-mono', text: row.requested.join(', ') || '—' }),
                el('td', { className: 'sp-mono', text: row.routerEcho.join(', ') || '—' }),
                el('td', {}, badge(row.matched === null ? 'Unverified' : row.matched ? 'Match' : 'Mismatch', row.matched ? 'success' : 'warning'), row.note ? el('span', { className: 'sp-hint', text: ` ${row.note}` }) : null),
            )),
        );

        const readiness = launchReadiness(ps, this.monitorStatus, this.monitorAgents, this.behaviorProfile, null);
        clear(
            locksNode,
            el('h2', { text: 'Locked actions and A5 status' }),
            el('p', { className: 'sp-hint', text: 'This page never writes Monitor settings, modifies Router grants, or executes blanket cleanup. Only the exclusive external fixture driver may journal temporary setup changes.' }),
            el('p', { className: 'sp-banner sp-banner-warning', text: 'A5 remains pending: foreign-grant-holder and foreign-policy scenarios stay synthetic until a reviewed three-list recovery fixture is provisioned and explicitly authorized.' }),
            readiness.blockedReasons.length
                ? el('p', { className: 'sp-hint', text: `Current lock reasons: ${readiness.blockedReasons.join(' | ')}` })
                : el('p', { className: 'sp-hint', text: 'No active lock reasons blocking disposable-test execution.' }),
        );
    }

    clearResumeState() {
        this.resumeIds = { runId: '', requestId: '', suiteId: '' };
        clearActiveResumeIdentifiers(this.storage);
    }
}
