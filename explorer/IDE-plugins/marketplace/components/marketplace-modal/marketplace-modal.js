import {
  callExplorerTool,
  parseToolResult
} from '/explorer/services/infrastructure/explorerApi.js';
import {
  buildAgentSettingsItems
} from '/explorer/web-components/modals/settings-modal/settings-agent-model.js';
import {
  ensureSettingsComponentRegistered,
  resolvePluginSettingsUrl
} from '/explorer/web-components/modals/settings-modal/settings-component-loader.js';
import {
  flattenPluginsByKey,
  getCachedRuntimePlugins
} from '/explorer/web-components/modals/settings-modal/settings-plugin-model.js';
import {
  fetchMarketplaceProof
} from '/explorer/services/infrastructure/authApi.js';
import {
  activateMarketplaceAgent,
  isFailedMarketplaceAgentUpdate,
  observeMarketplaceAgentUpdate
} from '/explorer/services/infrastructure/marketplaceActivation.mjs';
import {
  isRetryableMarketplaceStatusError
} from '/explorer/services/infrastructure/runtimeStatusEvents.js';
import {
    getVisibleMarketplaceCatalog,
    marketplaceAgentRepositoryName,
} from './marketplaceVisibility.js';

const MARKETPLACE_AGENT_STATUS_LABELS = Object.freeze({
  disabled: 'Disabled',
  starting: 'Starting up',
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed',
  paused: 'Paused',
  unknown: 'Unknown'
});
const MARKETPLACE_AGENT_STATUS_REFRESH_MS = 3000;
const AGENT_UPDATE_RESOURCE = 'agent-updates';
const AGENT_UPDATE_RESERVED = 'Another update is in progress.';
const AGENT_UPDATE_LISTING_UNAVAILABLE = 'Update status temporarily unavailable';
const AGENT_UPDATE_RESERVED_CODES = new Set(['operation_reserved', 'PLOINKY_WORKSPACE_MUTATION_RESERVED', 'PLOINKY_HOST_MUTATION_ACTIVE']);
const AGENT_UPDATE_OUTCOMES = Object.freeze({
    0: 'Update applied.',
    3: 'Update rolled back.',
    4: 'Recovery required.',
    5: 'Code activated, but the Router could not verify the running code.',
});
const AGENT_UPDATE_RESTART_SCOPES = Object.freeze({
    none: 'No restart',
    targeted: 'Targeted agents',
    repo: 'Agents in this repository',
    whole: 'Whole workspace',
});

export class MarketplaceModal {
  constructor(element, invalidate) {
    this.element = element;
    this.invalidate = invalidate;
    this.state = {
      marketplace: null,
      activeTab: 'agents',
      busy: false,
      status: 'Loading marketplace...',
      statusType: '',
      agentSearchInput: '',
      agentSearchQuery: '',
      activeRepoKindTab: 'agents',
      expandedAgentRepos: {},
      agentSettingsRaw: [],
      agentSettingsItems: [],
      agentSettingsDataLoaded: false,
      agentSettingsBusyKey: '',
      agentMutationBusyRef: '',
      agentMutationVerb: '',
      agentUpdatesByRef: new Map(),
      agentUpdate: null,
    };
    this.invalidate();
  }

  beforeRender() {}

  afterRender() {
        if (!this.element.isConnected) return;
    this.unloaded = false;
    this.repoNameInput = this.element.querySelector('#marketplaceRepoName');
    this.repoUrlInput = this.element.querySelector('#marketplaceRepoUrl');
    this.repoBranchInput = this.element.querySelector('#marketplaceRepoBranch');
    this.addRepoButton = this.element.querySelector('#marketplaceAddRepo');
    this.statusEl = this.element.querySelector('#marketplaceStatus');
    this.repositoriesEl = this.element.querySelector('#marketplaceRepositories');
    this.agentsEl = this.element.querySelector('#marketplaceAgents');
    this.agentSearchInput = this.element.querySelector('#marketplaceAgentSearch');
    this.tabButtons = Array.from(this.element.querySelectorAll('[data-tab]'));
    this.tabPanels = Array.from(this.element.querySelectorAll('[data-panel]'));
    this.repoKindButtons = Array.from(this.element.querySelectorAll('[data-repo-kind-tab]'));

    this.element.querySelector('[data-action="close"]')?.addEventListener('click', this.close);
    this.addRepoButton?.addEventListener('click', this.addRepository);
    this.repoUrlInput?.addEventListener('input', this.suggestRepoName);
    this.agentSearchInput?.addEventListener('input', this.handleAgentSearchInput);
    this.agentsEl?.addEventListener('click', this.handleAgentClick);
    this.repositoriesEl?.addEventListener('click', this.handleRepositoryClick);
    this.tabButtons.forEach(button => button.addEventListener('click', this.switchTab));
    this.repoKindButtons.forEach(button => button.addEventListener('click', this.switchRepoKindTab));

    this.renderState();
    if (!this.state.marketplace && !this.loadingStarted) {
      this.loadingStarted = true;
      this.initialLoad = this.loadMarketplace();
    } else if (this.canManageMarketplace() && !this.state.agentSettingsDataLoaded) {
      this.loadAgentSettingsData()
        .then(() => {
          this.renderAgents();
          this.syncInteractiveState();
        })
        .catch((error) => {
          this.setStatus(error?.message || 'Failed to load agent settings.', 'error');
        });
    }
    this.scheduleAgentStatusRefresh();
  }

  afterUnload() {
    this.unloaded = true;
    this.invalidateAgentStatusRefresh();
    this.marketplaceLoadController?.abort();
    this.agentActivationController?.abort();
    this.agentUpdateObservation?.abort();
    if (this.statusClearTimer) {
      clearTimeout(this.statusClearTimer);
      this.statusClearTimer = null;
    }
    if (this.agentSearchTimer) {
      clearTimeout(this.agentSearchTimer);
      this.agentSearchTimer = null;
    }
    if (this.agentStatusRefreshTimer) {
      clearTimeout(this.agentStatusRefreshTimer);
      this.agentStatusRefreshTimer = null;
    }
    this.element.querySelector('[data-action="close"]')?.removeEventListener('click', this.close);
    this.addRepoButton?.removeEventListener('click', this.addRepository);
    this.repoUrlInput?.removeEventListener('input', this.suggestRepoName);
    this.agentSearchInput?.removeEventListener('input', this.handleAgentSearchInput);
    this.agentsEl?.removeEventListener('click', this.handleAgentClick);
    this.repositoriesEl?.removeEventListener('click', this.handleRepositoryClick);
    this.tabButtons?.forEach(button => button.removeEventListener('click', this.switchTab));
    this.repoKindButtons?.forEach(button => button.removeEventListener('click', this.switchRepoKindTab));
  }

  close = () => {
    const dialog = this.element.closest('dialog');
    if (dialog && typeof dialog.close === 'function') {
      dialog.close();
      return;
    }
    window.close();
    setTimeout(() => {
      window.assistOS?.UI?.changeToDynamicPage?.('file-exp', 'file-exp');
    }, 100);
  };

  closeModal() {
    this.close();
  }

  setStatus(message, type = '') {
    if (this.statusClearTimer) {
      clearTimeout(this.statusClearTimer);
      this.statusClearTimer = null;
    }
    this.state.status = message;
    this.state.statusType = type;
    this.renderStatus();
  }

  dismissStatus = () => {
    this.setStatus('');
  };

  setBusy(busy) {
    this.state.busy = Boolean(busy);
    this.syncInteractiveState();
  }

  switchTab = (event) => {
    const tab = event.currentTarget?.dataset?.tab || 'agents';
    this.state.activeTab = tab === 'repos' ? 'repos' : 'agents';
    this.renderTabs();
  };

  switchRepoKindTab = (event) => {
    const tab = event.currentTarget?.dataset?.repoKindTab || 'agents';
    this.state.activeRepoKindTab = ['agents', 'others'].includes(tab) ? tab : 'agents';
    this.renderRepoKindTabs();
    this.renderRepositories();
    this.syncInteractiveState();
  };

  async fetchMarketplaceHalf(resource, { signal } = {}) {
    const response = await fetch(`/api/marketplace/${resource}`, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), {
        status: response.status,
        code: data?.error,
      });
    }
    return data.marketplace || data;
  }

  async requestMarketplace(actionBody = null, options = {}) {
    if (!actionBody) {
      const [repositories, agents] = await Promise.all([
        this.fetchMarketplaceHalf('repos', options),
        this.fetchMarketplaceHalf('agents', options)
      ]);
      const marketplace = { ...repositories, ...agents };
      return options.raw === true ? { ok: true, marketplace } : marketplace;
    }
    this.invalidateAgentStatusRefresh();
    if (actionBody.action === 'enable_agent') {
      const controller = new AbortController();
      this.agentActivationController = controller;
      try {
        const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
        const data = await activateMarketplaceAgent(actionBody, { signal, proofFetcher: fetchMarketplaceProof });
        const marketplace = data.marketplace || await this.fetchMarketplaceHalf('agents', { signal });
        return options.raw === true ? { ...data, marketplace } : marketplace;
      } finally {
        if (this.agentActivationController === controller) this.agentActivationController = null;
      }
    }
    const isAgentUpdate = actionBody.action === 'update_agent';
    const resource = isAgentUpdate ? AGENT_UPDATE_RESOURCE : actionBody.action === 'disable_agent' ? 'agents' : 'repos';
    const fetchOptions = {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      method: 'POST'
    };
    fetchOptions.headers['Content-Type'] = 'application/json';
    fetchOptions.body = JSON.stringify(actionBody);

    const sendRequest = async () => {
      const proof = await fetchMarketplaceProof({browserOnly: isAgentUpdate});
      delete fetchOptions.headers['x-ploinky-csrf-token'];
      delete fetchOptions.headers['x-ploinky-browser-csrf-token'];
      fetchOptions.headers[proof.header] = proof.csrfToken;
      const response = await fetch(`/api/marketplace/${resource}`, fetchOptions);
      const data = await response.json().catch(() => ({}));
      return { response, data };
    };

    let { response, data } = await sendRequest();
    if (response.status === 403 && ['csrf_invalid', 'browser_csrf_invalid'].includes(data?.error)) {
      ({ response, data } = await sendRequest());
    }
    if (isAgentUpdate && actionBody.preview === true && response.ok && data?.plan?.kind === 'refused') {
      return data;
    }
    // The Router can return a structured apply outcome on a non-success HTTP status.
    const applyFailure = actionBody.preview === false && isFailedMarketplaceAgentUpdate(data);
    if (isAgentUpdate && (applyFailure || [3, 4, 5].includes(data?.exit))
      && data.error !== 'agent_updates_disabled' && !AGENT_UPDATE_RESERVED_CODES.has(data.error) && ![401, 403].includes(response.status)) {
      return data;
    }
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), {
        status: response.status,
        code: data?.error,
        recoveryId: isAgentUpdate ? data?.recoveryId : undefined,
      });
    }
    if (isAgentUpdate && options.raw === true && response.status === 202) {
      return {...data, retryAfter: response.headers?.get('Retry-After')};
    }
    return options.raw === true ? data : data.marketplace;
  }

  async loadMarketplace() {
    const controller = new AbortController();
    this.marketplaceLoadController = controller;
    this.setBusy(true);
    try {
      const [marketplace, updateStatus] = await Promise.all([
        this.requestMarketplace(null, {signal: controller.signal}),
        this.loadAgentUpdates(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])),
      ]);
      if (this.unloaded || controller.signal.aborted) return;
      this.state.marketplace = marketplace;
      if (this.canManageMarketplace()) await this.loadAgentSettingsData();
      if (!this.unloaded) this.setStatus(updateStatus);
    } catch (error) {
      if (!this.unloaded) this.setStatus(error?.message || 'Failed to load marketplace.', 'error');
    } finally {
      this.marketplaceLoadController = null;
      this.state.busy = false;
      if (!this.unloaded) this.renderState();
    }
  }

    async loadAgentUpdates(signal) {
        try {
            const listing = await this.fetchMarketplaceHalf(AGENT_UPDATE_RESOURCE, {signal});
            if (signal?.aborted || this.unloaded) return '';
            this.state.agentUpdatesByRef = new Map();
            if (listing?.enabled === true && Array.isArray(listing.agents)) {
                for (const entry of listing.agents) {
                    if (entry?.updatable === true && typeof entry.repo === 'string' && typeof entry.agent === 'string') {
                        this.state.agentUpdatesByRef.set(`${entry.repo}/${entry.agent}`, entry);
                    }
                }
            }
        } catch (error) {
            if (signal?.aborted || this.unloaded) return '';
            if (error.status === 429) return AGENT_UPDATE_LISTING_UNAVAILABLE;
            this.state.agentUpdatesByRef = new Map();
            if (error.status === 409 && error.code === 'agent_updates_disabled') this.state.agentUpdate = null;
            if (error.status === 409 && AGENT_UPDATE_RESERVED_CODES.has(error.code)) return AGENT_UPDATE_RESERVED;
        }
        return '';
    }

    async updateAgent(ref, preview) {
        if (this.state.busy || this.state.agentMutationBusyRef) return;
        const target = this.state.agentUpdatesByRef.get(ref);
        if (!target || (!preview && (this.state.agentUpdate?.ref !== ref || !this.state.agentUpdate.preview))) return;

        this.state.agentUpdate = {ref, message: preview ? 'Preparing update preview…' : 'Applying update…'};
        this.setBusy(true);
        this.syncAgentUpdateRows();
        try {
            let result = await this.requestMarketplace({
                action: 'update_agent',
                repo: target.repo,
                agent: target.agent,
                preview,
            }, {raw: true});
            if (this.unloaded) return;
            if (!preview && result?.ok === true && result.outcome === 'running' && result.exit === null) {
                this.state.agentUpdate = {ref, message: 'Update in progress. Waiting for the workspace to report the result…', recoveryId: result.recoveryId};
                this.syncAgentUpdateRows();
                this.agentUpdateObservation = new AbortController();
                result = await observeMarketplaceAgentUpdate(result.operationId, {
                    signal: this.agentUpdateObservation.signal,
                    retryAfter: result.retryAfter,
                });
                if (this.unloaded) return;
            }

            const hasApplyOutcome = isFailedMarketplaceAgentUpdate(result)
                || (typeof result?.exit === 'number' && Object.hasOwn(AGENT_UPDATE_OUTCOMES, result.exit)
                    && (result.exit !== 0 || result.ok === true));
            if (preview && result?.plan?.kind === 'refused') {
                this.state.agentUpdate = {ref, refusal: result.plan, recoveryId: result.recoveryId};
            } else if (preview && result?.ok === true && result.exit === 0 && result.plan) {
                this.state.agentUpdate = {ref, preview: result};
            } else if (!preview && hasApplyOutcome) {
                this.state.agentUpdate = {ref, result};
                if (result.exit === 0) {
                    this.syncAgentUpdateRows();
                    const status = await this.loadAgentUpdates(AbortSignal.timeout(5000));
                    if (!this.unloaded && (status || this.state.status === AGENT_UPDATE_LISTING_UNAVAILABLE)) this.setStatus(status);
                }
            } else {
                this.state.agentUpdate = {
                    ref, message: preview ? 'The update preview is unavailable.' : 'The update result is unavailable.',
                    recoveryId: result?.recoveryId,
                };
            }
        } catch (error) {
            if (this.unloaded) return;
            if ((error.status === 409 && error.code === 'agent_updates_disabled') || error.status === 401) {
                this.state.agentUpdatesByRef = new Map();
                this.state.agentUpdate = null;
            } else {
                this.state.agentUpdate = {
                    ref,
                    message: error.status === 409 && AGENT_UPDATE_RESERVED_CODES.has(error.code)
                        ? AGENT_UPDATE_RESERVED
                        : preview ? 'The update preview is unavailable.' : 'The update result is unavailable.',
                    recoveryId: error.recoveryId,
                };
            }
        } finally {
            this.agentUpdateObservation = null;
            this.state.busy = false;
            if (!this.unloaded) {
                this.syncAgentUpdateRows();
                this.syncInteractiveState();
                this.scheduleAgentStatusRefresh();
            }
        }
    }

    makeAgentUpdateButton(ref, preview) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'marketplace-agent-update-button';
        button.dataset.agentUpdateRef = ref;
        button.dataset.agentUpdatePreview = String(preview);
        button.disabled = this.state.busy || Boolean(this.state.agentMutationBusyRef);
        button.textContent = preview ? 'Update' : 'Apply';
        return button;
    }

    syncAgentUpdateRows() {
        for (const row of this.agentsEl?.querySelectorAll('[data-marketplace-agent-ref]') || []) {
            this.syncAgentUpdateRow(row, row.querySelector('.marketplace-agent-controls'));
        }
    }

    syncAgentUpdateRow(row, controls) {
        const ref = row.dataset.marketplaceAgentRef;
        const button = controls?.querySelector('[data-agent-update-ref]');
        if (this.state.agentUpdatesByRef?.has(ref)) {
            if (!button) controls?.append(this.makeAgentUpdateButton(ref, true));
        } else {
            button?.remove();
        }

        row.querySelector('.marketplace-agent-update')?.remove();
        if (this.state.agentUpdate?.ref === ref) row.append(this.renderAgentUpdate(this.state.agentUpdate));
    }

    renderAgentUpdate(update) {
        const panel = document.createElement('section');
        panel.className = 'marketplace-agent-update';
        const feedback = document.createElement('div');
        feedback.setAttribute('role', 'status');
        panel.append(feedback);
        const addText = text => {
            const line = document.createElement('p');
            line.textContent = text;
            feedback.append(line);
        };
        const addRecoveryId = recoveryId => {
            if (typeof recoveryId === 'string' && recoveryId) addText(`Recovery ID: ${recoveryId}`);
        };
        const addRefusalReasons = plan => {
            const reasons = Array.isArray(plan?.reasons) ? plan.reasons : [];
            for (const reason of reasons) {
                if (typeof reason?.code === 'string' && reason.code) addText(reason.code);
            }
        };
        if (update.message) {
            addText(update.message);
            addRecoveryId(update.recoveryId);
            return panel;
        }
        if (update.refusal) {
            addText('Update not possible');
            addRefusalReasons(update.refusal);
            addRecoveryId(update.recoveryId);
            return panel;
        }

        const payload = update.preview || update.result;
        const scope = payload.restartScope ?? payload.plan?.kind;
        const knownScope = typeof scope === 'string' && Object.hasOwn(AGENT_UPDATE_RESTART_SCOPES, scope);
        if (update.result) {
            addText(payload.exit === 1 ? `Update failed: ${payload.outcome}` : AGENT_UPDATE_OUTCOMES[payload.exit]);
            if (payload.exit === 1 && payload.plan?.kind === 'refused') addRefusalReasons(payload.plan);
        }
        if (update.preview || (scope !== undefined && scope !== 'refused')) {
            addText(`Restart scope: ${knownScope ? AGENT_UPDATE_RESTART_SCOPES[scope] : 'Unknown'}`);
        }
        if (update.preview) {
            addText(knownScope
                ? (scope === 'whole' ? 'Whole-workspace restart required.' : 'Whole-workspace restart not required.')
                : 'Whole-workspace restart requirement unknown.');
            const files = payload.plan.changedPaths ?? payload.plan.changedFiles;
            const paths = !payload.plan.changedPathsUnavailable && Array.isArray(files)
                ? files.flatMap(file => {
                    const path = typeof file === 'string' ? file : file?.path;
                    if (typeof path !== 'string' || !path) return [];
                    return [typeof file?.status === 'string' && file.status ? `${file.status} ${path}` : path];
                })
                : null;
            const truncated = paths !== null && payload.plan.changedPathsTruncated === true;
            addText(paths === null ? 'Changed files unavailable.' : paths.length || truncated ? 'Changed files' : 'No changed files.');
            if (paths?.length) {
                const list = document.createElement('ul');
                for (const path of paths) {
                    const item = document.createElement('li');
                    item.textContent = path;
                    list.append(item);
                }
                feedback.append(list);
            }
            if (truncated) addText('and more');
            panel.append(this.makeAgentUpdateButton(update.ref, false));
        }
        addRecoveryId(payload.recoveryId);
        if (update.result && payload.exit === 0 && ['staged', 'unsynced'].includes(payload.metadata)) {
            addText('The code is live. Repository metadata still needs to be synchronized.');
        }
        for (const warning of Array.isArray(payload.warnings) ? payload.warnings : []) {
            if (typeof warning === 'string' && warning) addText(warning);
        }
        return panel;
    }

  invalidateAgentStatusRefresh() {
    this.agentStatusRevision = (this.agentStatusRevision || 0) + 1;
    this.agentStatusRefreshController?.abort();
    if (this.agentStatusRefreshTimer) {
      clearTimeout(this.agentStatusRefreshTimer);
      this.agentStatusRefreshTimer = null;
    }
  }

  marketplaceStructure(marketplace) {
    const {repositories, agents} = getVisibleMarketplaceCatalog(marketplace);
    return JSON.stringify({
      canManage: marketplace?.permissions?.canManage === true,
      repositories: repositories.map(({name, displayName, url, description, kind, installed}) => ({name, displayName, url, description, kind, installed})),
      agents: agents.map(({ref, repo, name, about, enableModes}) => ({ref, repo, name, about, enableModes})),
    });
  }

  applyMarketplaceSnapshot(marketplace) {
    const structureChanged = this.marketplaceStructure(this.state.marketplace) !== this.marketplaceStructure(marketplace);
    this.state.marketplace = marketplace;
    if (structureChanged) {
      this.renderState();
      return;
    }
    const {repositories, agents} = getVisibleMarketplaceCatalog(marketplace);
    for (const agent of agents) this.updateAgentRuntimeUi(agent);
    const rows = this.repositoriesEl?.querySelectorAll?.('[data-marketplace-repo-name]') || [];
    for (const row of rows) {
      const repository = repositories.find(repo => repo.name === row.dataset.marketplaceRepoName);
      const note = row.querySelector('.marketplace-meta');
      if (repository && note) this.updateRepositoryCount(note, repository);
    }
    this.syncInteractiveState();
  }

  mergeMarketplaceSnapshot(partial) {
    if (!partial) return;
    this.applyMarketplaceSnapshot({ ...this.state.marketplace, ...partial });
  }

  updateRepositoryCount(note, repository) {
    const count = Number(repository.activeAgentsCount || 0);
    note.textContent = count > 0
      ? `${count} enabled agent${count === 1 ? '' : 's'} will be removed if this repo is uninstalled.`
      : '';
    note.hidden = count === 0;
  }

  updateAgentRuntimeUi(agent) {
    const agentRef = String(agent?.ref || `${agent?.repo || ''}/${agent?.name || ''}`);
    const rows = this.agentsEl?.querySelectorAll?.('[data-marketplace-agent-ref]') || [];
    const row = Array.from(rows).find(candidate => candidate.dataset.marketplaceAgentRef === agentRef);
    if (!row) return;

    const status = row.querySelector('.marketplace-agent-status');
    if (status) this.updateAgentStatusElement(status, agent);

    const settingsButton = row.querySelector('[data-agent-settings-key]');
    if (settingsButton) this.updateAgentSettingsButton(settingsButton, agent);

    const mode = row.querySelector('[data-enable-mode-for]');
    const modes = Array.isArray(agent.enableModes) && agent.enableModes.length
      ? agent.enableModes : ['isolated', 'global', 'devel'];
    if (mode && agent.active === true && modes.includes(agent.enableMode)) mode.value = agent.enableMode;

    const toggle = row.querySelector('[data-agent-ref]');
    if (toggle) {
      toggle.dataset.active = agent.active ? 'true' : 'false';
      toggle.classList.toggle('active', agent.active === true);
      toggle.textContent = this.state.agentMutationBusyRef === agentRef
        ? `${this.state.agentMutationVerb || (agent.active ? 'Disabling' : 'Enabling')}...`
        : (agent.active ? 'Disable' : 'Enable');
    }
  }

  async loadAgentSettingsData() {
    let pluginsByLocation = getCachedRuntimePlugins();
    if (!pluginsByLocation) {
      const pluginsPayload = await callExplorerTool('collect_ide_plugins', {}, { raw: true, withLoader: false });
      pluginsByLocation = parseToolResult(pluginsPayload) || {};
    }
    this.state.agentSettingsRaw = Array.isArray(pluginsByLocation?.agentSettings)
      ? pluginsByLocation.agentSettings
      : [];
    const pluginItems = flattenPluginsByKey(pluginsByLocation);
    this.state.agentSettingsItems = buildAgentSettingsItems(this.state.agentSettingsRaw, pluginItems, { isAdmin: true });
    this.state.agentSettingsDataLoaded = true;
  }

  suggestRepoName = () => {
    if (!this.repoNameInput || this.repoNameInput.value.trim()) return;
    const url = String(this.repoUrlInput?.value || '').trim();
    const match = url.match(/\/([^/?#]+?)(?:\.git)?(?:[?#].*)?$/);
    if (!match) return;
    const name = match[1].replace(/[^a-zA-Z0-9_.-]+/g, '-');
    if (name) this.repoNameInput.value = name;
  };

  handleAgentSearchInput = (event) => {
    const value = String(event.target?.value || '').trim();
    this.state.agentSearchInput = value;
    if (this.agentSearchTimer) {
      clearTimeout(this.agentSearchTimer);
    }
    this.agentSearchTimer = setTimeout(() => {
      this.agentSearchTimer = null;
      this.state.agentSearchQuery = this.state.agentSearchInput;
      this.renderAgents();
      this.syncInteractiveState();
    }, 500);
  };

  addRepository = async () => {
    if (this.state.busy || this.state.agentMutationBusyRef) return;
    const name = String(this.repoNameInput?.value || '').trim();
    const url = String(this.repoUrlInput?.value || '').trim();
    const branch = String(this.repoBranchInput?.value || '').trim();
    if (!url) {
      this.setStatus('Repository URL is required.', 'error');
      return;
    }
    this.setBusy(true);
    this.setStatus(`Installing ${name || url}...`);
    try {
      const response = await this.requestMarketplace({
        action: 'install_repo',
        url,
        ...(name ? { name } : {}),
        ...(branch ? { branch } : {})
      }, { raw: true });
      this.mergeMarketplaceSnapshot(response?.marketplace || response);
      this.repoNameInput.value = '';
      this.repoUrlInput.value = '';
      this.repoBranchInput.value = '';
      const result = response?.result || {};
      this.setStatus(`${result.name || name || url} installed.`);
    } catch (error) {
      this.setStatus(error?.message || 'Failed to install repository.', 'error');
    } finally {
      this.state.busy = false;
      this.renderState();
    }
  };

  handleAgentClick = async (event) => {
    if (this.state.busy) return;

    const repoToggle = event.target?.closest?.('[data-repo-tree-toggle]');
    if (repoToggle) {
      this.toggleAgentRepo(repoToggle.dataset.repoName || '');
      return;
    }

    const updateButton = event.target?.closest?.('[data-agent-update-ref]');
    if (updateButton) {
      if (!updateButton.disabled) {
        await this.updateAgent(updateButton.dataset.agentUpdateRef, updateButton.dataset.agentUpdatePreview === 'true');
      }
      return;
    }

    const settingsButton = event.target?.closest?.('[data-agent-settings-key]');
    if (settingsButton) {
      if (settingsButton.disabled || settingsButton.dataset.agentOperational !== 'true') return;
      await this.openAgentSettings(settingsButton.dataset.agentSettingsKey || '');
      return;
    }

    const button = event.target?.closest?.('[data-agent-ref]');
    if (!button) return;
    if (this.state.agentMutationBusyRef) return;

    const agentRef = button.dataset.agentRef || '';
    const active = button.dataset.active === 'true';
    const controls = button.closest?.('.marketplace-agent-controls');
    const modeSelect = controls?.querySelector?.('[data-enable-mode-for]');
    // An empty mode lets Ploinky apply the agent manifest's default mode.
    const mode = String(modeSelect?.value || button.dataset.enableMode || '').trim();

    this.state.agentMutationBusyRef = agentRef;
    this.state.agentMutationVerb = active ? 'Disabling' : 'Enabling';
    this.setStatus(`${this.state.agentMutationVerb} ${agentRef}...`);
    for (const agent of getVisibleMarketplaceCatalog(this.state.marketplace).agents) this.updateAgentRuntimeUi(agent);
    this.syncInteractiveState();
    try {
      const marketplace = await this.requestMarketplace({
        action: active ? 'disable_agent' : 'enable_agent',
        agentRef,
        ...(!active ? { mode } : {})
      });
      if (this.unloaded) return;
      this.mergeMarketplaceSnapshot(marketplace);
      this.setStatus(`${agentRef} ${active ? 'disabled' : 'enabled'}.`);
    } catch (error) {
      if (this.unloaded) return;
      this.setStatus(error?.message || 'Failed to update agent.', 'error');
    } finally {
      this.state.agentMutationBusyRef = '';
      this.state.agentMutationVerb = '';
      if (!this.unloaded) {
        for (const agent of getVisibleMarketplaceCatalog(this.state.marketplace).agents) this.updateAgentRuntimeUi(agent);
        this.syncInteractiveState();
        this.scheduleAgentStatusRefresh();
      }
    }
  };

  normalizeAgentSettingsMatchKey(value) {
    return String(value || '').trim().toLowerCase();
  }

  getAgentSettingsCandidates(agent) {
    const repo = String(agent?.repo || '').trim();
    const name = String(agent?.name || '').trim();
    const ref = String(agent?.ref || '').trim();
    return new Set([
      ref,
      name,
      repo && name ? `${repo}/${name}` : '',
      ref.includes('/') ? ref.split('/').pop() : ''
    ].map((value) => this.normalizeAgentSettingsMatchKey(value)).filter(Boolean));
  }

  getAgentSettingsItem(agent) {
    const candidates = this.getAgentSettingsCandidates(agent);
    return (this.state.agentSettingsItems || []).find((item) => {
      if (!item?.available) return false;
      const ownerAgent = this.normalizeAgentSettingsMatchKey(item.ownerAgent);
      const key = this.normalizeAgentSettingsMatchKey(item.key);
      return candidates.has(ownerAgent) || candidates.has(key);
    }) || null;
  }

  async openAgentSettings(key) {
    if (!key || !this.canManageMarketplace()) return;
    if (!this.state.agentSettingsDataLoaded) {
      await this.loadAgentSettingsData();
    }
    const item = (this.state.agentSettingsItems || []).find((entry) => entry?.key === key);
    if (!item || !item.available || !item.sourcePlugin || (!item.settingsUrl && !item.settingsComponent)) {
      this.setStatus('Agent settings are not available.', 'error');
      return;
    }

    this.state.agentSettingsBusyKey = key;
    this.syncInteractiveState();

    try {
      if (item.settingsUrl) {
        if (!this.openAgentSettingsUrlPopup(item)) {
          throw new Error(`Invalid settings URL for ${key}.`);
        }
        this.setStatus(`${item.label || item.component} settings opened.`);
        return;
      }

      await ensureSettingsComponentRegistered({
        ...item.sourcePlugin,
        settingsComponent: item.settingsComponent
      });
      const modal = await assistOS.UI.createReactiveModal(item.settingsComponent, {
        agentSettings: {
          key: item.key,
          label: item.label,
          ownerAgent: item.ownerAgent,
          scope: item.scope,
          settingsComponent: item.settingsComponent,
          settingsUrl: item.settingsUrl,
          assetRootPath: item.assetRootPath
        }
      });
      modal?.classList?.add?.('marketplace-agent-settings-dialog');
      this.setStatus(`${item.label} settings opened.`);
    } catch (error) {
      this.setStatus(error?.message || `Failed to open settings for ${key}.`, 'error');
    } finally {
      this.state.agentSettingsBusyKey = '';
      this.syncInteractiveState();
    }
  }

  openAgentSettingsUrlPopup(item) {
    const settingsUrl = resolvePluginSettingsUrl(item);
    if (!settingsUrl) return false;

    const dialog = document.createElement('dialog');
    dialog.className = 'modal marketplace-agent-settings-dialog';

    const header = document.createElement('div');
    header.className = 'modal-header';

    const title = document.createElement('div');
    title.className = 'modal-title';
    title.textContent = item.label || item.key || 'Agent settings';

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'marketplace-agent-settings-close';
    closeButton.setAttribute('aria-label', 'Close settings');
    closeButton.textContent = 'Close';

    const body = document.createElement('div');
    body.className = 'marketplace-agent-settings-dialog-body';

    const frame = document.createElement('iframe');
    frame.className = 'marketplace-agent-settings-frame';
    frame.title = title.textContent;
    frame.src = settingsUrl;

    body.append(frame);
    header.append(title, closeButton);
    dialog.append(header, body);
    document.body.append(dialog);

    closeButton.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();
    return true;
  }

  toggleAgentRepo = (repoName) => {
    const name = String(repoName || '').trim();
    if (!name) return;
    const expandedAgentRepos = { ...(this.state.expandedAgentRepos || {}) };
    expandedAgentRepos[name] = !Boolean(expandedAgentRepos[name]);
    this.state.expandedAgentRepos = expandedAgentRepos;
    this.renderAgents();
    this.syncInteractiveState();
  };

  handleRepositoryClick = async (event) => {
    const button = event.target?.closest?.('[data-repo-name]');
    if (!button || this.state.busy || this.state.agentMutationBusyRef) return;
    const name = button.dataset.repoName || '';
    const installed = button.dataset.installed === 'true';
    const url = button.dataset.repoUrl || '';
    this.setBusy(true);
    this.setStatus(`${installed ? 'Uninstalling' : 'Installing'} ${name || url}...`);
    try {
      const payload = installed
        ? { action: 'uninstall_repo', target: name || url }
        : { action: 'install_repo', url, ...(name ? { name } : {}) };
      const response = await this.requestMarketplace(payload, { raw: true });
      this.mergeMarketplaceSnapshot(response?.marketplace || response);
      const resultName = response?.result?.name || name || url;
      this.setStatus(`${resultName} ${installed ? 'uninstalled' : 'installed'}.`);
    } catch (error) {
      this.setStatus(error?.message || 'Failed to update repository installation.', 'error');
    } finally {
      this.state.busy = false;
      this.renderState();
    }
  };

  renderStatus() {
    if (!this.statusEl) return;
    const message = this.state.status || '';
    const isError = this.state.statusType === 'error';
    this.statusEl.replaceChildren();
    this.statusEl.classList.toggle('error', isError);
    this.statusEl.setAttribute('role', isError ? 'alert' : 'status');
    if (!message) return;
    const text = document.createElement('span');
    text.textContent = message;
    this.statusEl.append(text);
    if (isError) {
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'marketplace-status-dismiss';
      dismiss.setAttribute('aria-label', 'Dismiss error');
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', this.dismissStatus, { once: true });
      this.statusEl.append(dismiss);
    }
  }

  syncInteractiveState() {
    const busy = this.state.busy === true;
    const mutationBusy = Boolean(this.state.agentMutationBusyRef);
    const canManage = this.canManageMarketplace();
    if (this.addRepoButton) this.addRepoButton.disabled = busy || mutationBusy;

    this.repositoriesEl?.querySelectorAll?.('[data-repo-name]')?.forEach((button) => {
      const unavailable = button.dataset.installed !== 'true' && !button.dataset.repoUrl;
      button.disabled = busy || mutationBusy || unavailable;
    });
    this.agentsEl?.querySelectorAll?.('[data-agent-ref]')?.forEach((button) => {
      button.disabled = busy || mutationBusy;
    });
    this.agentsEl?.querySelectorAll?.('[data-agent-update-ref]')?.forEach((button) => {
      button.disabled = busy || mutationBusy;
    });
    this.agentsEl?.querySelectorAll?.('[data-agent-settings-key]')?.forEach((button) => {
      const isOperational = button.dataset.agentOperational === 'true';
      button.disabled = busy
        || !isOperational
        || this.state.agentSettingsBusyKey === button.dataset.agentSettingsKey;
      button.setAttribute('aria-disabled', button.disabled ? 'true' : 'false');
    });
    this.agentsEl?.querySelectorAll?.('[data-enable-mode-for]')?.forEach((select) => {
      const toggle = select.closest?.('.marketplace-agent-controls')?.querySelector?.('[data-agent-ref]');
      const isPendingAgent = select.dataset.enableModeFor === this.state.agentMutationBusyRef;
      const disabled = busy || isPendingAgent || !canManage || toggle?.dataset.active === 'true';
      select.toggleAttribute('disabled', disabled);
      select.webSkelPresenter?.applyDisabledState?.();
    });
  }

  renderState() {
    this.renderTabs();
    const canManage = this.canManageMarketplace();
    this.renderStatus();
    if (this.agentSearchInput && this.agentSearchInput.value !== this.state.agentSearchInput) {
      this.agentSearchInput.value = this.state.agentSearchInput;
    }
    this.element.querySelector('.marketplace-repo-tools')?.classList.toggle('hidden', !canManage);
    this.renderRepoKindTabs();
    this.renderRepositories();
    this.renderAgents();
    this.syncInteractiveState();
    this.scheduleAgentStatusRefresh();
  }

  canManageMarketplace() {
    return this.state.marketplace?.permissions?.canManage === true;
  }

  renderTabs() {
    const active = this.state.activeTab || 'agents';
    this.tabButtons?.forEach(button => {
      const isActive = button.dataset.tab === active;
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    this.tabPanels?.forEach(panel => {
      const isActive = panel.dataset.panel === active;
      panel.classList.toggle('hidden', !isActive);
      panel.hidden = !isActive;
    });
  }

  renderRepoKindTabs() {
    const active = ['agents', 'others'].includes(this.state.activeRepoKindTab)
      ? this.state.activeRepoKindTab
      : 'agents';
    this.repoKindButtons?.forEach(button => {
      const isActive = button.dataset.repoKindTab === active;
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
  }

  repoMatchesKindTab(repo, activeTab = this.state.activeRepoKindTab) {
    const kind = String(repo?.kind || '').trim().toLowerCase();
    if (activeTab === 'others') {
      return kind !== 'agents' && kind !== 'skills' && kind !== 'mixed';
    }
    return kind === 'agents';
  }

  renderRepositories() {
    if (!this.repositoriesEl) return;
    const {repositories} = getVisibleMarketplaceCatalog(this.state.marketplace);
    if (!repositories.length) {
      this.repositoriesEl.innerHTML = '<div class="marketplace-empty">No repositories found.</div>';
      return;
    }
    const activeRepoKindTab = ['agents', 'others'].includes(this.state.activeRepoKindTab)
      ? this.state.activeRepoKindTab
      : 'agents';
    const filteredRepositories = repositories.filter(repo => this.repoMatchesKindTab(repo, activeRepoKindTab));
    if (!filteredRepositories.length) {
      const label = activeRepoKindTab === 'others' ? 'other' : 'agent';
      this.repositoriesEl.innerHTML = `<div class="marketplace-empty">No ${label} repositories found.</div>`;
      return;
    }

    this.repositoriesEl.replaceChildren(...filteredRepositories.map(repo => {
      const canManage = this.canManageMarketplace();
      const row = document.createElement('article');
      row.className = 'marketplace-row';
      row.dataset.marketplaceRepoName = repo.name;
      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'marketplace-title';
      title.textContent = repo.displayName || repo.name;
      const description = document.createElement('div');
      description.className = 'marketplace-description';
      description.textContent = repo.description || repo.url || '';
      const note = document.createElement('div');
      note.className = 'marketplace-meta';
      this.updateRepositoryCount(note, repo);
      info.append(title, description, note);
      row.append(info);
      if (canManage) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `marketplace-repo-toggle${repo.installed ? ' active' : ''}`;
        toggle.dataset.repoName = repo.name;
        toggle.dataset.repoUrl = repo.url || '';
        toggle.dataset.installed = repo.installed ? 'true' : 'false';
        toggle.disabled = this.state.busy || Boolean(this.state.agentMutationBusyRef) || (!repo.installed && !repo.url);
        toggle.textContent = repo.installed ? 'Uninstall' : 'Install';
        row.append(toggle);
      }
      return row;
    }));
  }

  getAgentDisplayName(agent) {
    const ref = String(agent?.ref || '').trim();
    if (ref.includes('/')) {
      const parts = ref.split('/');
      return parts[parts.length - 1] || ref;
    }
    if (agent?.name) return String(agent.name);
    return ref || 'Unknown agent';
  }

  getAgentLifecycleStatus(agent) {
    if (agent?.active !== true) return 'disabled';
    if (agent?.running === true) return 'running';

    const status = String(agent?.status || '').trim().toLowerCase();
    if (status === 'running') {
      return agent?.running === false ? 'stopped' : 'running';
    }
    if (Object.hasOwn(MARKETPLACE_AGENT_STATUS_LABELS, status) && status !== 'disabled') {
      return status;
    }
    return 'unknown';
  }

  getAgentStatusPresentation(agent) {
    const status = this.getAgentLifecycleStatus(agent);
    return {
      status,
      label: MARKETPLACE_AGENT_STATUS_LABELS[status],
      detail: String(agent?.statusDetail || '').trim()
    };
  }

  isAgentOperational(agent) {
    return this.getAgentLifecycleStatus(agent) === 'running' && agent?.running === true;
  }

  updateAgentStatusElement(element, agent) {
    const presentation = this.getAgentStatusPresentation(agent);
    element.className = `marketplace-agent-status ${presentation.status}`;
    element.textContent = presentation.label;
    element.setAttribute('aria-label', `${this.getAgentDisplayName(agent)} status: ${presentation.label}`);
    if (presentation.detail) element.title = presentation.detail;
    else element.removeAttribute('title');
  }

  updateAgentSettingsButton(button, agent) {
    const isOperational = this.isAgentOperational(agent);
    button.dataset.agentOperational = isOperational ? 'true' : 'false';
    button.disabled = this.state.busy
      || !isOperational
      || this.state.agentSettingsBusyKey === button.dataset.agentSettingsKey;
    button.setAttribute('aria-disabled', button.disabled ? 'true' : 'false');
    if (isOperational) button.removeAttribute('title');
    else button.title = `Configure is available once ${this.getAgentDisplayName(agent)} is running.`;
  }

  scheduleAgentStatusRefresh() {
    if (this.agentStatusRefreshTimer || this.agentStatusRefreshController) return;
    if (this.unloaded || this.agentStatusRefreshStopped || !this.state.marketplace) return;
    this.agentStatusRefreshTimer = setTimeout(() => {
      this.agentStatusRefreshTimer = null;
      void this.refreshAgentStatuses();
    }, MARKETPLACE_AGENT_STATUS_REFRESH_MS);
  }

  async refreshAgentStatuses() {
    if (this.unloaded || this.agentStatusRefreshStopped || this.agentStatusRefreshController) return;
    if (this.state.busy || this.state.agentMutationBusyRef) {
      this.scheduleAgentStatusRefresh();
      return;
    }
    const controller = new AbortController();
    const revision = this.agentStatusRevision || 0;
    this.agentStatusRefreshController = controller;
    try {
      const agents = await this.fetchMarketplaceHalf('agents', { signal: controller.signal });
      if (this.unloaded || controller.signal.aborted || revision !== (this.agentStatusRevision || 0)) return;
      this.mergeMarketplaceSnapshot(agents);
    } catch (error) {
      if (this.unloaded || controller.signal.aborted || revision !== (this.agentStatusRevision || 0)) return;
      if (!isRetryableMarketplaceStatusError(error)) {
        this.agentStatusRefreshStopped = true;
        if (this.state.statusType !== 'error') this.setStatus(error?.message || 'Failed to refresh marketplace.', 'error');
        if ([401, 403].includes(Number(error?.status))) {
          this.state.agentUpdatesByRef = new Map();
          this.state.agentUpdate = null;
          this.state.marketplace = {
            ...this.state.marketplace,
            permissions: {...this.state.marketplace?.permissions, canManage: false},
          };
          this.renderState();
        }
      }
    } finally {
      if (this.agentStatusRefreshController === controller) this.agentStatusRefreshController = null;
      this.scheduleAgentStatusRefresh();
    }
  }

  renderAgents() {
    if (!this.agentsEl) return;
    const {repositories, agents} = getVisibleMarketplaceCatalog(this.state.marketplace);
    const canManage = this.canManageMarketplace();
    const noRepoName = '__no_repo__';
    const noRepoLabel = '(No repository)';

    if (!repositories.length && !agents.length) {
      this.agentsEl.innerHTML = '<div class="marketplace-empty">No agents found.</div>';
      return;
    }

    const agentsByRepo = new Map();
    for (const agent of agents) {
      const repoName = marketplaceAgentRepositoryName(agent) || noRepoName;
      const list = agentsByRepo.get(repoName);
      if (list) {
        list.push(agent);
      } else {
        agentsByRepo.set(repoName, [agent]);
      }
    }

    const repoEntries = [];
    const usedRepoNames = new Set();
    for (const repo of repositories) {
      const repoName = String(repo?.name || '').trim() || noRepoName;
      usedRepoNames.add(repoName);
      repoEntries.push({
        repoName,
        repoLabel: repoName === noRepoName ? noRepoLabel : (repo.displayName || repoName),
        repo,
        agents: agentsByRepo.get(repoName) || [],
        hasMetadata: true
      });
    }

    for (const [repoName, list] of agentsByRepo.entries()) {
      if (usedRepoNames.has(repoName)) continue;
      repoEntries.push({
        repoName,
        repoLabel: repoName === noRepoName ? noRepoLabel : repoName,
        repo: { name: repoName === noRepoName ? '' : repoName },
        agents: list,
        hasMetadata: false
      });
    }

    const query = String(this.state.agentSearchQuery || '').trim().toLowerCase();
    const hasQuery = Boolean(query);
    const queryIncludes = (value) => String(value || '').toLowerCase().includes(query);

    const filteredEntries = repoEntries.filter(entry => {
      const repo = entry.repo || {};
      const repoMatches = !hasQuery
        ? true
        : [
            entry.repoLabel,
            repo.url,
            repo.description,
            repo.kind
          ].some(value => queryIncludes(value));

      const matchingAgents = hasQuery
        ? entry.agents.filter(agent => {
            const searchValues = [
              agent.ref,
              agent.repo,
              agent.name,
              `${agent.repo || ''}/${agent.name || ''}`
            ];
            return searchValues.some(value => queryIncludes(value));
          })
        : [];

      entry.matchingAgents = matchingAgents;
      return !hasQuery || repoMatches || matchingAgents.length > 0;
    });

    if (!filteredEntries.length) {
      this.agentsEl.innerHTML = '<div class="marketplace-empty">No agents or repositories match the search.</div>';
      return;
    }

    const createAgentRow = (agent) => {
      const row = document.createElement('article');
      row.className = 'marketplace-row marketplace-agent-row';
      row.dataset.marketplaceAgentRef = agent.ref;

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'marketplace-title';
      const name = document.createElement('span');
      name.textContent = this.getAgentDisplayName(agent);
      const status = document.createElement('span');
      this.updateAgentStatusElement(status, agent);
      title.append(name, status);

      const about = document.createElement('div');
      about.className = 'marketplace-description';
      about.textContent = agent.about || 'No description';
      info.append(title, about);

      row.append(info);
      const controls = document.createElement('div');
      controls.className = 'marketplace-agent-controls';
      const isPendingAgent = this.state.agentMutationBusyRef === agent.ref;

      const modes = Array.isArray(agent.enableModes) && agent.enableModes.length
        ? agent.enableModes
        : ['isolated', 'global', 'devel'];
      const currentMode = modes.includes(agent.enableMode) ? agent.enableMode : modes[0];
      const modeSelect = document.createElement('select');
      modeSelect.className = 'marketplace-enable-mode';
      modeSelect.dataset.enableModeFor = agent.ref;
      modeSelect.name = 'enableMode';
      modeSelect.setAttribute('aria-label', `Runtime mode for ${this.getAgentDisplayName(agent)}`);
      modeSelect.disabled = this.state.busy || isPendingAgent || !canManage || agent.active;
      for (const mode of modes) {
        const option = document.createElement('option');
        option.value = mode;
        option.textContent = mode;
        option.selected = mode === currentMode;
        modeSelect.append(option);
      }
      controls.append(modeSelect);

      if (canManage) {
        const settingsItem = this.getAgentSettingsItem(agent);
        if (settingsItem) {
          const settingsButton = document.createElement('button');
          settingsButton.type = 'button';
          settingsButton.className = 'marketplace-agent-settings';
          settingsButton.dataset.agentSettingsKey = settingsItem.key;
          this.updateAgentSettingsButton(settingsButton, agent);
          settingsButton.textContent = 'Configure';
          controls.append(settingsButton);
        }

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `marketplace-agent-toggle${agent.active ? ' active' : ''}`;
        toggle.dataset.agentRef = agent.ref;
        toggle.dataset.active = agent.active ? 'true' : 'false';
        toggle.dataset.enableMode = currentMode;
        toggle.disabled = this.state.busy || Boolean(this.state.agentMutationBusyRef);
        toggle.textContent = isPendingAgent
          ? `${this.state.agentMutationVerb || (agent.active ? 'Disabling' : 'Enabling')}...`
          : (agent.active ? 'Disable' : 'Enable');
        controls.append(toggle);
      }
      row.append(controls);
      this.syncAgentUpdateRow(row, controls);
      return row;
    };

    this.agentsEl.replaceChildren(...filteredEntries.map(entry => {
      const repoMatches = !hasQuery
        ? false
        : [
            entry.repoLabel,
            entry.repo.url,
            entry.repo.description,
            entry.repo.kind
          ].some(value => queryIncludes(value));
      const hasAgentMatches = hasQuery ? entry.matchingAgents.length > 0 : false;
      const isExpandedBySearch = hasQuery && (repoMatches || hasAgentMatches);
      const isExpanded = Boolean(isExpandedBySearch || this.state.expandedAgentRepos?.[entry.repoName]);
      const visibleAgents = hasQuery ? entry.matchingAgents : entry.agents;
      const hasAgents = (entry.agents || []).length > 0;

      const wrapper = document.createElement('article');
      wrapper.className = 'marketplace-repo-tree-node';

      const header = document.createElement('div');
      header.className = 'marketplace-row marketplace-repo-row';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `marketplace-tree-toggle${isExpanded ? ' expanded' : ''}`;
      toggle.dataset.repoTreeToggle = '1';
      toggle.dataset.repoName = entry.repoName;
      toggle.disabled = !hasAgents;
      toggle.setAttribute('aria-expanded', String(Boolean(isExpanded)));
      toggle.setAttribute('aria-label', `${isExpanded ? 'Collapse' : 'Expand'} agents for ${entry.repoLabel}`);
      const arrow = document.createElement('span');
      arrow.className = 'marketplace-tree-arrow';
      arrow.textContent = '›';
      toggle.append(arrow);

      const info = document.createElement('div');
      info.className = 'marketplace-repo-info';
      const title = document.createElement('div');
      title.className = 'marketplace-title marketplace-repo-title';
      title.textContent = entry.repoLabel;
      info.append(title);

      header.append(toggle, info);

      const children = document.createElement('div');
      children.className = 'marketplace-agent-tree-children';
      children.dataset.repoName = entry.repoName;
      children.hidden = !isExpanded;

      if (visibleAgents.length > 0) {
        children.replaceChildren(...visibleAgents.map(createAgentRow));
      } else {
        children.innerHTML = `<div class="marketplace-empty marketplace-tree-empty">${
          hasQuery ? 'No agents match the search in this repository.' : 'No agents in this repository.'
        }</div>`;
      }

      wrapper.append(header, children);
      return wrapper;
    }));
  }
}
