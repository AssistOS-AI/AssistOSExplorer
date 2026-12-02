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
  activateMarketplaceAgent
} from '/explorer/services/infrastructure/marketplaceActivation.mjs';
import {
  isRetryableMarketplaceStatusError
} from '/explorer/services/infrastructure/runtimeStatusEvents.js';
import {
    getVisibleMarketplaceCatalog,
    marketplaceAgentRepositoryName,
} from './marketplaceVisibility.js';
import {
    AGENT_ACTIONS,
    AGENT_GROUPS,
    agentActionState,
    agentGroupKey,
    agentInstanceLabel,
    agentInstances,
    agentLifecycleStatus,
    agentMatchesQuery,
    agentStatusPresentation,
    rowReason,
} from './marketplaceAgentModel.js';

const MARKETPLACE_AGENT_STATUS_REFRESH_MS = 3000;
const MARKETPLACE_SEARCH_DELAY_MS = 200;
const REPOSITORY_GROUPS = Object.freeze([
  Object.freeze({key: 'installed', title: 'Installed'}),
  Object.freeze({key: 'available', title: 'Available'})
]);
// Notes belong to one instance, named by its alias, or to the agent as a whole. `*` is not a valid alias.
const AGENT_SCOPE = '*';
const noteKey = (agentRef, scope) => `${agentRef}\n${scope}`;
const REFRESH_AFTER_MUTATION_MS = 10_000;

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
      repoSearchInput: '',
      repoSearchQuery: '',
      activeRepoKindTab: 'agents',
      collapsedGroups: {},
      agentSettingsRaw: [],
      agentSettingsItems: [],
      agentSettingsDataLoaded: false,
      agentSettingsBusyKey: '',
      agentMutationBusyRef: '',
      agentMutationVerb: '',
      agentMutationAction: '',
      agentMutationAlias: '',
      agentNotes: {}
    };
    this.agentRows = new Map();
    this.agentGroupEls = new Map();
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
    this.noticeEl = this.element.querySelector('#marketplaceNotice');
    this.repositoriesEl = this.element.querySelector('#marketplaceRepositories');
    this.agentsEl = this.element.querySelector('#marketplaceAgents');
    this.agentSearchInput = this.element.querySelector('#marketplaceAgentSearch');
    this.repoSearchInput = this.element.querySelector('#marketplaceRepoSearch');
    this.tabButtons = Array.from(this.element.querySelectorAll('[data-tab]'));
    this.tabPanels = Array.from(this.element.querySelectorAll('[data-panel]'));
    this.searchInputs = Array.from(this.element.querySelectorAll('[data-search-for]'));
    this.repoKindButtons = Array.from(this.element.querySelectorAll('[data-repo-kind-tab]'));
    this.listViewEl = this.element.querySelector('[data-view="list"]');
    this.detailsViewEl = this.element.querySelector('[data-view="details"]');
    this.detailsTitleEl = this.element.querySelector('#marketplaceDetailsTitle');
    this.detailsBodyEl = this.element.querySelector('#marketplaceDetailsBody');
    this.detailsBackButton = this.element.querySelector('#marketplaceDetailsBack');
    // A new render has new containers: rows and groups are built for them again.
    this.agentRows = new Map();
    this.agentGroupEls = new Map();

    this.element.querySelector('[data-action="close"]')?.addEventListener('click', this.close);
    this.addRepoButton?.addEventListener('click', this.addRepository);
    this.repoUrlInput?.addEventListener('input', this.suggestRepoName);
    this.agentSearchInput?.addEventListener('input', this.handleAgentSearchInput);
    this.repoSearchInput?.addEventListener('input', this.handleRepoSearchInput);
    this.agentsEl?.addEventListener('click', this.handleAgentClick);
    this.repositoriesEl?.addEventListener('click', this.handleRepositoryClick);
    this.detailsBackButton?.addEventListener('click', this.closeAgentSettings);
    this.tabButtons.forEach(button => button.addEventListener('click', this.switchTab));
    this.repoKindButtons.forEach(button => button.addEventListener('click', this.switchRepoKindTab));
    for (const buttons of [this.tabButtons, this.repoKindButtons]) {
      buttons.forEach(button => button.addEventListener('keydown', this.handleTabKey));
    }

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
    if (this.statusClearTimer) {
      clearTimeout(this.statusClearTimer);
      this.statusClearTimer = null;
    }
    for (const timer of ['agentSearchTimer', 'repoSearchTimer', 'agentStatusRefreshTimer']) {
      if (!this[timer]) continue;
      clearTimeout(this[timer]);
      this[timer] = null;
    }
    this.element.querySelector('[data-action="close"]')?.removeEventListener('click', this.close);
    this.addRepoButton?.removeEventListener('click', this.addRepository);
    this.repoUrlInput?.removeEventListener('input', this.suggestRepoName);
    this.agentSearchInput?.removeEventListener('input', this.handleAgentSearchInput);
    this.repoSearchInput?.removeEventListener('input', this.handleRepoSearchInput);
    this.agentsEl?.removeEventListener('click', this.handleAgentClick);
    this.repositoriesEl?.removeEventListener('click', this.handleRepositoryClick);
    this.detailsBackButton?.removeEventListener('click', this.closeAgentSettings);
    this.tabButtons?.forEach(button => button.removeEventListener('click', this.switchTab));
    this.repoKindButtons?.forEach(button => button.removeEventListener('click', this.switchRepoKindTab));
    for (const buttons of [this.tabButtons, this.repoKindButtons]) {
      buttons?.forEach(button => button.removeEventListener('keydown', this.handleTabKey));
    }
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

  // Arrow keys move between the tabs of one list and select the one they reach.
  handleTabKey = (event) => {
    const buttons = this.tabButtons.includes(event.currentTarget) ? this.tabButtons : this.repoKindButtons;
    const index = buttons.indexOf(event.currentTarget);
    const next = {ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: buttons.length - 1}[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const button = buttons[(next + buttons.length) % buttons.length];
    button.focus();
    button.click();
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
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), { status: response.status });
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
    if (actionBody.action === 'enable_agent' || Object.hasOwn(AGENT_ACTIONS, actionBody.action)) {
      const controller = new AbortController();
      this.agentActivationController = controller;
      try {
        const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
        const data = await activateMarketplaceAgent(actionBody, {
          signal, proofFetcher: fetchMarketplaceProof, onAccepted: options.onAccepted,
        });
        // The receipt decides the outcome; the catalog is only refreshed. A failed read is repeated by the poll.
        const marketplace = data.marketplace || await this.fetchMarketplaceHalf('agents', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(REFRESH_AFTER_MUTATION_MS)])
        }).catch((error) => {
          if (signal.aborted) throw error;
          return null;
        });
        return options.raw === true ? { ...data, marketplace } : marketplace;
      } finally {
        if (this.agentActivationController === controller) this.agentActivationController = null;
      }
    }
    const resource = actionBody.action === 'disable_agent' ? 'agents' : 'repos';
    const fetchOptions = {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      method: 'POST'
    };
    fetchOptions.headers['Content-Type'] = 'application/json';
    fetchOptions.body = JSON.stringify(actionBody);

    const sendRequest = async () => {
      const proof = await fetchMarketplaceProof();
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
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), {status: response.status});
    }
    return options.raw === true ? data : data.marketplace;
  }

  async loadMarketplace() {
    const controller = new AbortController();
    this.marketplaceLoadController = controller;
    this.setBusy(true);
    try {
      const marketplace = await this.requestMarketplace(null, {signal: controller.signal});
      if (this.unloaded || controller.signal.aborted) return;
      this.state.marketplace = marketplace;
      if (this.canManageMarketplace()) await this.loadAgentSettingsData();
      if (!this.unloaded) this.setStatus('');
    } catch (error) {
      if (!this.unloaded) this.setStatus(error?.message || 'Failed to load marketplace.', 'error');
    } finally {
      this.marketplaceLoadController = null;
      this.state.busy = false;
      if (!this.unloaded) this.renderState();
    }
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
      production: marketplace?.permissions?.production === true,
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
    this.placeAgentRows();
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
    const notes = [];
    if (count > 0) {
      notes.push(`${count} enabled agent${count === 1 ? '' : 's'} will be removed if this repo is uninstalled.`);
    }
    // The router unregisters a workspace checkout and keeps its files, but deletes a managed clone.
    if (repository.installed && repository.hasSkills) {
      notes.push(repository.workspacePath
        ? `Uninstalling keeps its files, including its skills, in ${repository.workspacePath}.`
        : 'Uninstalling also deletes the skills in this repo.');
    }
    note.textContent = notes.join(' ');
    note.hidden = notes.length === 0;
  }

  agentRow(agentRef) {
    const rows = this.agentsEl?.querySelectorAll?.('[data-marketplace-agent-ref]') || [];
    return Array.from(rows).find(candidate => candidate.dataset.marketplaceAgentRef === agentRef)
      || this.agentRows?.get(agentRef) || null;
  }

  agentRefOf(agent) {
    return String(agent?.ref || `${agent?.repo || ''}/${agent?.name || ''}`);
  }

  // Updates one existing row in place. The row, its controls and the focus on them stay.
  updateAgentRuntimeUi(agent) {
    const agentRef = this.agentRefOf(agent);
    const row = this.agentRow(agentRef);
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
      const toggling = this.state.agentMutationBusyRef === agentRef && !this.state.agentMutationAction;
      toggle.textContent = toggling
        ? `${this.state.agentMutationVerb || (agent.active ? 'Disabling' : 'Enabling')}...`
        : (agent.active ? 'Disable' : 'Enable');
    }
    this.updateAgentInstances(row, agent);
  }

  // Restart and Reinstall act on one instance. An agent with one instance carries the buttons in
  // its own row; several instances each get a line of their own.
  updateAgentInstances(row, agent) {
    const actions = row.querySelector('.marketplace-agent-actions');
    const list = row.querySelector('.marketplace-agent-instances');
    if (!actions || !list) return;
    const agentRef = this.agentRefOf(agent);
    const instances = agentInstances(agent);
    const several = instances.length > 1;
    const single = several ? null : (instances[0] || null);

    const alias = row.querySelector('.marketplace-agent-alias');
    if (alias) {
      alias.textContent = single?.alias ? `as ${single.alias}` : '';
      alias.hidden = !single?.alias;
    }
    actions.hidden = several;
    const states = several ? [] : this.updateActionButtons(actions, agent, single);
    const reason = row.querySelector('.marketplace-agent-reason');
    if (reason) {
      reason.textContent = this.canManageMarketplace() ? rowReason(states) : '';
      reason.hidden = !reason.textContent;
    }
    // The row shows every note that no instance line of this agent shows.
    const shownByLines = several ? instances.map(instance => instance.alias) : [];
    this.updateRowNote(row.querySelector('.marketplace-agent-note'), agentRef, this.latestNote(agentRef, scope => !shownByLines.includes(scope)), states);

    list.hidden = !several;
    const existing = new Map(Array.from(list.children).map(line => [line.dataset.agentInstanceAlias, line]));
    const lines = several ? instances.map(instance => {
      const line = existing.get(instance.alias) || this.createInstanceLine(agent, instance);
      this.updateInstanceLine(line, agent, instance);
      return line;
    }) : [];
    if (lines.length !== list.children.length || lines.some((line, index) => list.children[index] !== line)) {
      this.replaceKeepingFocus(list, lines);
    }
  }

  createInstanceLine(agent, instance) {
    const line = document.createElement('div');
    line.className = 'marketplace-agent-instance';
    line.dataset.agentInstanceAlias = instance.alias;
    line.setAttribute('role', 'group');
    line.setAttribute('aria-label', `${this.getAgentDisplayName(agent)}, ${agentInstanceLabel(instance)}`);
    const label = document.createElement('span');
    label.className = 'marketplace-agent-instance-label';
    label.textContent = agentInstanceLabel(instance);
    const status = document.createElement('span');
    status.className = 'marketplace-instance-status';
    const actions = document.createElement('div');
    actions.className = 'marketplace-agent-actions';
    const note = document.createElement('p');
    note.className = 'marketplace-agent-note';
    note.setAttribute('role', 'status');
    const reason = document.createElement('p');
    reason.className = 'marketplace-agent-reason';
    line.append(label, status, actions, reason, note);
    this.createActionButtons(actions, agent);
    return line;
  }

  updateInstanceLine(line, agent, instance) {
    const status = line.querySelector('.marketplace-instance-status');
    const presentation = agentStatusPresentation(instance);
    status.className = `marketplace-instance-status marketplace-agent-state ${presentation.status}`;
    status.textContent = presentation.label;
    if (presentation.detail) status.title = presentation.detail;
    else status.removeAttribute('title');
    const states = this.updateActionButtons(line.querySelector('.marketplace-agent-actions'), agent, instance);
    const reason = line.querySelector('.marketplace-agent-reason');
    reason.textContent = this.canManageMarketplace() ? rowReason(states) : '';
    reason.hidden = !reason.textContent;
    const agentRef = this.agentRefOf(agent);
    this.updateRowNote(line.querySelector('.marketplace-agent-note'), agentRef, this.latestNote(agentRef, scope => scope === instance.alias), states);
  }

  createActionButtons(container, agent) {
    if (!this.canManageMarketplace()) return;
    const agentRef = this.agentRefOf(agent);
    for (const [action, definition] of Object.entries(AGENT_ACTIONS)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `gray-button marketplace-action marketplace-action-${definition.field}`;
      button.dataset.agentAction = action;
      button.dataset.agentTarget = agentRef;
      button.textContent = definition.label;
      container.append(button);
    }
  }

  // Unavailable buttons stay focusable (aria-disabled), so a keyboard user can reach the reason.
  updateActionButtons(container, agent, instance) {
    const states = [];
    const buttons = container?.querySelectorAll?.('[data-agent-action]') || [];
    for (const button of buttons) {
      const action = button.dataset.agentAction;
      const definition = AGENT_ACTIONS[action];
      const alias = instance?.alias || '';
      const state = agentActionState(action, agent, instance, this.state.marketplace?.permissions);
      const own = this.state.agentMutationBusyRef === this.agentRefOf(agent)
        && this.state.agentMutationAction === action && this.state.agentMutationAlias === alias;
      const blocked = this.state.busy === true || Boolean(this.state.agentMutationBusyRef);
      button.dataset.agentAlias = alias;
      button.dataset.agentActionAvailable = state.available ? 'true' : 'false';
      button.textContent = own || state.pending ? definition.pending : definition.label;
      button.setAttribute('aria-disabled', state.available && !blocked ? 'false' : 'true');
      button.setAttribute('aria-busy', own || state.pending ? 'true' : 'false');
      button.title = state.available ? definition.hint : state.reason;
      states.push(state);
    }
    return states;
  }

  latestNote(agentRef, matches) {
    return Object.values(this.state.agentNotes || {})
      .filter(note => note.agentRef === agentRef && matches(note.scope))
      .sort((left, right) => right.sequence - left.sequence)[0] || null;
  }

  // An explanation of why an action was unavailable goes away once every action is available.
  updateRowNote(element, agentRef, latest, states) {
    if (!element) return;
    const note = latest?.type === 'info' && states.length && states.every(state => state.available) ? null : latest;
    element.hidden = !note;
    element.className = `marketplace-agent-note${note?.type ? ` ${note.type}` : ''}`;
    element.setAttribute('role', note?.type === 'error' ? 'alert' : 'status');
    const text = note?.text || '';
    const key = note ? noteKey(agentRef, note.scope) : '';
    if (element.dataset.noteText === text && element.dataset.noteType === (note?.type || '') && element.dataset.noteKey === key) return;
    element.dataset.noteKey = key;
    element.dataset.noteText = text;
    element.dataset.noteType = note?.type || '';
    const message = document.createElement('span');
    message.textContent = text;
    element.replaceChildren(message);
    if (note?.type !== 'error') return;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'marketplace-status-dismiss';
    dismiss.dataset.dismissNote = key;
    dismiss.setAttribute('aria-label', 'Dismiss error');
    dismiss.textContent = 'Dismiss';
    element.append(dismiss);
  }

  setAgentNote(agentRef, scope, type, text) {
    const notes = { ...(this.state.agentNotes || {}) };
    const key = noteKey(agentRef, scope);
    this.noteSequence = (this.noteSequence || 0) + 1;
    if (text) notes[key] = { agentRef, scope, type, text, sequence: this.noteSequence };
    else delete notes[key];
    this.state.agentNotes = notes;
    const agent = getVisibleMarketplaceCatalog(this.state.marketplace).agents.find(item => this.agentRefOf(item) === agentRef);
    if (agent) this.updateAgentRuntimeUi(agent);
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
    this.state.agentSearchInput = String(event.target?.value || '').trim();
    if (this.agentSearchTimer) clearTimeout(this.agentSearchTimer);
    this.agentSearchTimer = setTimeout(() => {
      this.agentSearchTimer = null;
      this.state.agentSearchQuery = this.state.agentSearchInput;
      this.renderAgents();
      this.syncInteractiveState();
    }, MARKETPLACE_SEARCH_DELAY_MS);
  };

  handleRepoSearchInput = (event) => {
    this.state.repoSearchInput = String(event.target?.value || '').trim();
    if (this.repoSearchTimer) clearTimeout(this.repoSearchTimer);
    this.repoSearchTimer = setTimeout(() => {
      this.repoSearchTimer = null;
      this.state.repoSearchQuery = this.state.repoSearchInput;
      this.renderRepositories();
      this.syncInteractiveState();
    }, MARKETPLACE_SEARCH_DELAY_MS);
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

    const groupToggle = event.target?.closest?.('[data-agent-group-toggle]');
    if (groupToggle) {
      this.toggleAgentGroup(groupToggle.dataset.agentGroupToggle || '');
      return;
    }

    const dismiss = event.target?.closest?.('[data-dismiss-note]');
    if (dismiss) {
      const [agentRef, scope = AGENT_SCOPE] = String(dismiss.dataset.dismissNote || '').split('\n');
      const row = this.agentRow(agentRef);
      const line = Array.from(row?.querySelectorAll?.('[data-agent-instance-alias]') || [])
        .find(candidate => candidate.dataset.agentInstanceAlias === scope);
      this.setAgentNote(agentRef, scope, '', '');
      (line?.querySelector?.('[data-agent-action]') || row?.querySelector?.('[data-agent-ref]'))?.focus?.();
      return;
    }

    const settingsButton = event.target?.closest?.('[data-agent-settings-key]');
    if (settingsButton) {
      if (settingsButton.disabled || settingsButton.dataset.agentOperational !== 'true') return;
      await this.openAgentSettings(settingsButton.dataset.agentSettingsKey || '', settingsButton);
      return;
    }

    const actionButton = event.target?.closest?.('[data-agent-action]');
    if (actionButton) {
      await this.runAgentAction(actionButton.dataset.agentAction, actionButton.dataset.agentTarget, actionButton.dataset.agentAlias || '');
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

    const verb = active ? 'Disabling' : 'Enabling';
    await this.mutateAgent({
      agentRef, verb,
      body: {
        action: active ? 'disable_agent' : 'enable_agent',
        agentRef,
        ...(!active ? { mode } : {})
      },
      sending: `${verb}…`,
      accepted: 'Enable accepted. Waiting for Ploinky to finish…',
      done: active ? 'Disabled.' : 'Enabled.',
      failure: 'Failed to update agent.'
    });
  };

  async runAgentAction(action, agentRef, alias = '') {
    const definition = AGENT_ACTIONS[action];
    if (!definition || this.state.busy || this.state.agentMutationBusyRef) return;
    const agent = getVisibleMarketplaceCatalog(this.state.marketplace).agents.find(item => this.agentRefOf(item) === agentRef);
    const instances = agentInstances(agent);
    const instance = instances.find(item => item.alias === alias) || null;
    const state = agentActionState(action, agent, instance, this.state.marketplace?.permissions);
    if (!state.available) {
      this.setAgentNote(agentRef, alias, 'info', state.reason);
      return;
    }
    await this.mutateAgent({
      agentRef, alias, action, verb: definition.pending,
      body: { action, agentRef, ...(alias ? { alias } : {}) },
      sending: `Sending the ${definition.noun} request…`,
      accepted: `${definition.label} accepted. Waiting for Ploinky to finish…`,
      done: definition.done,
      failure: `${definition.label} failed.`
    });
  }

  // One agent mutation at a time. Its progress and outcome are shown in the agent's own row, and
  // the row's state is read from Ploinky again when it ends, whatever the outcome.
  async mutateAgent({ agentRef, alias = '', action = '', verb, body, sending, accepted, done, failure }) {
    // Outcomes and explanations of earlier actions are over. A failure stays until it is dismissed
    // or the same row, or the same instance line, starts another action.
    const scope = action ? alias : AGENT_SCOPE;
    const own = getVisibleMarketplaceCatalog(this.state.marketplace).agents.find(item => this.agentRefOf(item) === agentRef);
    const lines = agentInstances(own).length > 1 ? agentInstances(own).map(instance => instance.alias) : [];
    const replaced = note => note.agentRef === agentRef && (lines.includes(scope) ? note.scope === scope : !lines.includes(note.scope));
    this.state.agentNotes = Object.fromEntries(Object.entries(this.state.agentNotes || {})
      .filter(([, note]) => note.type === 'error' && !replaced(note)));
    Object.assign(this.state, {
      agentMutationBusyRef: agentRef, agentMutationVerb: verb, agentMutationAction: action, agentMutationAlias: alias
    });
    this.setAgentNote(agentRef, scope, 'pending', sending);
    this.refreshAgentRows();
    let outcome = { type: 'success', text: done };
    try {
      const marketplace = await this.requestMarketplace(body, {
        onAccepted: () => { if (!this.unloaded) this.setAgentNote(agentRef, scope, 'pending', accepted); }
      });
      if (this.unloaded) return;
      this.mergeMarketplaceSnapshot(marketplace);
    } catch (error) {
      if (this.unloaded) return;
      outcome = { type: 'error', text: error?.message || failure };
      await this.refreshAfterFailure();
    } finally {
      Object.assign(this.state, {
        agentMutationBusyRef: '', agentMutationVerb: '', agentMutationAction: '', agentMutationAlias: ''
      });
      if (!this.unloaded) {
        const agent = getVisibleMarketplaceCatalog(this.state.marketplace).agents.find(item => this.agentRefOf(item) === agentRef);
        if (agent) this.expandGroup(agentGroupKey(agent));
        this.setAgentNote(agentRef, scope, outcome.type, outcome.text);
        this.refreshAgentRows();
        this.scheduleAgentStatusRefresh();
      }
    }
  }

  async refreshAfterFailure() {
    try {
      const agents = await this.fetchMarketplaceHalf('agents', { signal: AbortSignal.timeout(REFRESH_AFTER_MUTATION_MS) });
      if (!this.unloaded) this.mergeMarketplaceSnapshot(agents);
    } catch (_) {
      // The regular refresh reads the state again; the mutation's own error is what the row shows.
    }
  }

  refreshAgentRows() {
    for (const agent of getVisibleMarketplaceCatalog(this.state.marketplace).agents) this.updateAgentRuntimeUi(agent);
    this.placeAgentRows();
    this.syncInteractiveState();
  }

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

  // Configure opens inside Marketplace: the settings replace the list until Back returns to it.
  async openAgentSettings(key, opener = null) {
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
      const content = item.settingsUrl
        ? this.createSettingsFrame(item)
        : await this.createSettingsComponent(item);
      if (this.unloaded) return;
      this.settingsOpener = opener;
      this.showDetails(`${item.label || item.key} settings`, content);
      this.setStatus('');
    } catch (error) {
      this.setStatus(error?.message || `Failed to open settings for ${key}.`, 'error');
    } finally {
      this.state.agentSettingsBusyKey = '';
      if (!this.unloaded) this.syncInteractiveState();
    }
  }

  createSettingsFrame(item) {
    const settingsUrl = resolvePluginSettingsUrl(item);
    if (!settingsUrl) throw new Error(`Invalid settings URL for ${item.key}.`);
    const frame = document.createElement('iframe');
    frame.className = 'marketplace-details-frame';
    frame.title = `${item.label || item.key} settings`;
    frame.src = settingsUrl;
    return frame;
  }

  // Agent settings components are written for a dialog and close the nearest one. They get a
  // dialog element that is part of this page, so closing it returns to the list.
  async createSettingsComponent(item) {
    await ensureSettingsComponentRegistered({
      ...item.sourcePlugin,
      settingsComponent: item.settingsComponent
    });
    const props = {
      agentSettings: {
        key: item.key,
        label: item.label,
        ownerAgent: item.ownerAgent,
        scope: item.scope,
        settingsComponent: item.settingsComponent,
        settingsUrl: item.settingsUrl,
        assetRootPath: item.assetRootPath
      }
    };
    const host = document.createElement('dialog');
    host.className = `modal ${item.settingsComponent}-dialog marketplace-details-component`;
    host.setAttribute('open', '');
    // WebSkel dispatches a bubbling `close` when a component closes with a result: it must not
    // reach the panel around Marketplace. Only the settings that are shown can return to the list.
    host.addEventListener('close', (event) => {
      event.stopPropagation();
      if (event.target === host && this.detailsBodyEl?.contains(host)) this.closeAgentSettings();
    });
    const proxy = assistOS.UI.createElement(item.settingsComponent, host, props, { 'data-presenter': item.settingsComponent }, true);
    Object.assign(host, { component: item.settingsComponent, cssClass: item.settingsComponent, componentProps: props, _componentProxy: proxy });
    return host;
  }

  showDetails(title, content) {
    if (!this.detailsViewEl || !this.listViewEl) return;
    this.detailsTitleEl.textContent = title;
    this.detailsBodyEl.replaceChildren(content);
    this.listViewEl.hidden = true;
    this.detailsViewEl.hidden = false;
    this.detailsTitleEl.focus();
  }

  closeAgentSettings = () => {
    if (!this.detailsViewEl || this.detailsViewEl.hidden) return;
    this.detailsViewEl.hidden = true;
    this.listViewEl.hidden = false;
    this.detailsBodyEl.replaceChildren();
    const opener = this.settingsOpener;
    this.settingsOpener = null;
    if (opener?.isConnected) opener.focus();
  };

  toggleAgentGroup(key) {
    if (!AGENT_GROUPS.some(group => group.key === key)) return;
    this.state.collapsedGroups = { ...(this.state.collapsedGroups || {}), [key]: this.state.collapsedGroups?.[key] !== true };
    this.renderGroupState(key);
  }

  expandGroup(key) {
    if (this.state.collapsedGroups?.[key] !== true) return;
    this.state.collapsedGroups = { ...this.state.collapsedGroups, [key]: false };
    this.renderGroupState(key);
  }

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

  renderNotice() {
    if (!this.noticeEl) return;
    const production = this.state.marketplace?.permissions?.production === true && this.canManageMarketplace();
    this.noticeEl.hidden = !production;
    this.noticeEl.textContent = production
      ? 'Production: Restart, Reinstall and repository changes are off here. Agent code changes only through the deploy workflow.'
      : '';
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
    // A native `disabled` would drop the focus of the button that was just pressed.
    this.agentsEl?.querySelectorAll?.('[data-agent-ref]')?.forEach((button) => {
      button.setAttribute('aria-disabled', busy || mutationBusy ? 'true' : 'false');
    });
    this.agentsEl?.querySelectorAll?.('[data-agent-action]')?.forEach((button) => {
      const available = button.dataset.agentActionAvailable === 'true';
      button.setAttribute('aria-disabled', available && !busy && !mutationBusy ? 'false' : 'true');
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
    this.renderNotice();
    for (const [input, value] of [[this.agentSearchInput, this.state.agentSearchInput], [this.repoSearchInput, this.state.repoSearchInput]]) {
      if (input && input.value !== value) input.value = value;
    }
    this.element.querySelector('.marketplace-repo-tools')?.classList.toggle('hidden', !canManage || this.state.marketplace?.permissions?.production === true);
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
    this.markTabs(this.tabButtons, button => button.dataset.tab === active);
    this.searchInputs?.forEach(input => { input.hidden = input.dataset.searchFor !== active; });
    this.tabPanels?.forEach(panel => {
      const isActive = panel.dataset.panel === active;
      panel.classList.toggle('hidden', !isActive);
      panel.hidden = !isActive;
    });
  }

  markTabs(buttons, isSelected) {
    buttons?.forEach(button => {
      const selected = isSelected(button);
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      button.tabIndex = selected ? 0 : -1;
    });
  }

  renderRepoKindTabs() {
    const active = ['agents', 'others'].includes(this.state.activeRepoKindTab)
      ? this.state.activeRepoKindTab
      : 'agents';
    this.markTabs(this.repoKindButtons, button => button.dataset.repoKindTab === active);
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
    const empty = (text) => {
      const message = document.createElement('div');
      message.className = 'marketplace-empty settings-empty-state';
      message.textContent = text;
      this.repositoriesEl.replaceChildren(message);
    };
    if (!this.state.marketplace) {
      empty('Loading repositories…');
      return;
    }
    if (!repositories.length) {
      empty('No repositories found.');
      return;
    }
    const activeRepoKindTab = ['agents', 'others'].includes(this.state.activeRepoKindTab)
      ? this.state.activeRepoKindTab
      : 'agents';
    const ofKind = repositories.filter(repo => this.repoMatchesKindTab(repo, activeRepoKindTab));
    if (!ofKind.length) {
      empty(`No ${activeRepoKindTab === 'others' ? 'other' : 'agent'} repositories found.`);
      return;
    }
    const query = String(this.state.repoSearchQuery || '').trim().toLowerCase();
    const matching = ofKind.filter(repo => !query || [repo.name, repo.displayName, repo.url, repo.description]
      .some(value => String(value || '').toLowerCase().includes(query)));
    if (!matching.length) {
      empty('No repositories match the search.');
      return;
    }

    this.repositoriesEl.replaceChildren(...REPOSITORY_GROUPS.flatMap(group => {
      const members = matching.filter(repo => (repo.installed === true) === (group.key === 'installed'));
      if (!members.length) return [];
      const section = document.createElement('section');
      section.className = 'marketplace-group';
      section.dataset.repoGroup = group.key;
      const heading = document.createElement('h3');
      heading.className = 'marketplace-group-heading';
      const title = document.createElement('span');
      title.textContent = group.title;
      const count = document.createElement('span');
      count.className = 'marketplace-group-count';
      count.textContent = String(members.length);
      heading.append(title, count);
      const list = document.createElement('div');
      list.className = 'marketplace-group-rows';
      list.append(...members.map(repo => this.createRepositoryRow(repo)));
      section.append(heading, list);
      return [section];
    }));
  }

  createRepositoryRow(repo) {
    const row = document.createElement('article');
    row.className = 'marketplace-row marketplace-repository-row';
    row.dataset.marketplaceRepoName = repo.name;
    row.setAttribute('aria-label', repo.displayName || repo.name);
    const info = document.createElement('div');
    info.className = 'marketplace-identity';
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
    if (this.canManageMarketplace() && this.state.marketplace?.permissions?.production !== true) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `gray-button marketplace-action marketplace-repo-toggle${repo.installed ? ' active' : ''}`;
      toggle.dataset.repoName = repo.name;
      toggle.dataset.repoUrl = repo.url || '';
      toggle.dataset.installed = repo.installed ? 'true' : 'false';
      toggle.disabled = this.state.busy || Boolean(this.state.agentMutationBusyRef) || (!repo.installed && !repo.url);
      toggle.textContent = repo.installed ? 'Uninstall' : 'Install';
      row.append(toggle);
    }
    return row;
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
    return agentLifecycleStatus(agent);
  }

  getAgentStatusPresentation(agent) {
    return agentStatusPresentation(agent);
  }

  isAgentOperational(agent) {
    return agentLifecycleStatus(agent) === 'running' && agent?.running === true;
  }

  updateAgentStatusElement(element, agent) {
    const presentation = agentStatusPresentation(agent);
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

  // Rebuilds the list for a changed catalog, permission or search. A row whose own structure is
  // unchanged is kept, so its controls, chosen mode and focus survive.
  renderAgents() {
    if (!this.agentsEl) return;
    const {repositories, agents} = getVisibleMarketplaceCatalog(this.state.marketplace);
    if (!this.state.marketplace || !agents.length) {
      this.agentRows = new Map();
      this.showAgentsMessage(this.state.marketplace ? 'No agents found.' : 'Loading agents…');
      return;
    }
    const repositoryByName = new Map(repositories.map(repo => [String(repo?.name || ''), repo]));
    const query = String(this.state.agentSearchQuery || '').trim().toLowerCase();
    const previous = this.agentRows;
    this.agentRows = new Map();
    for (const agent of agents) {
      const repository = repositoryByName.get(marketplaceAgentRepositoryName(agent));
      if (!agentMatchesQuery(agent, repository, query)) continue;
      const agentRef = this.agentRefOf(agent);
      const signature = this.agentRowSignature(agent, repository);
      let row = previous?.get(agentRef);
      if (row?.dataset.rowSignature !== signature) {
        row = this.createAgentRow(agent, repository);
        row.dataset.rowSignature = signature;
      }
      this.agentRows.set(agentRef, row);
    }
    if (!this.agentRows.size) {
      this.showAgentsMessage('No agents or repositories match the search.');
      return;
    }
    this.placeAgentRows();
    for (const agent of agents) this.updateAgentRuntimeUi(agent);
  }

  agentRowSignature(agent, repository) {
    return JSON.stringify([
      this.canManageMarketplace(), agent.ref, agent.repo, agent.name, agent.about, agent.enableModes,
      repository?.displayName || '', this.getAgentSettingsItem(agent)?.key || '',
    ]);
  }

  showAgentsMessage(text) {
    const message = document.createElement('div');
    message.className = 'marketplace-empty settings-empty-state';
    message.textContent = text;
    this.agentsEl.replaceChildren(message);
  }

  // Puts every listed row into the group of its current state. Rows already in place are not touched.
  placeAgentRows() {
    if (!this.agentsEl || !this.agentRows?.size) return;
    const {agents} = getVisibleMarketplaceCatalog(this.state.marketplace);
    const members = new Map(AGENT_GROUPS.map(group => [group.key, []]));
    for (const agent of agents) {
      const row = this.agentRows.get(this.agentRefOf(agent));
      if (row) members.get(agentGroupKey(agent)).push(row);
    }
    // Moving an element drops the focus inside it. The focused control is remembered before any
    // group changes and gets its focus back once every row is in its place; its group opens.
    const focused = document.activeElement;
    const focusedRow = [...this.agentRows.values()].find(row => row.contains?.(focused)) || null;
    const sections = [];
    for (const group of AGENT_GROUPS) {
      const section = this.agentGroupEls?.get(group.key) || this.createAgentGroup(group);
      const rows = members.get(group.key);
      const list = section.querySelector('.marketplace-group-rows');
      if (rows.length !== list.children.length || rows.some((row, index) => list.children[index] !== row)) {
        list.replaceChildren(...rows);
      }
      if (focusedRow && rows.includes(focusedRow) && focusedRow.contains(focused)) this.expandGroup(group.key);
      section.querySelector('.marketplace-group-count').textContent = String(rows.length);
      section.hidden = rows.length === 0;
      this.renderGroupState(group.key);
      sections.push(section);
    }
    if (sections.some((section, index) => this.agentsEl.children[index] !== section) || this.agentsEl.children.length !== sections.length) {
      this.agentsEl.replaceChildren(...sections);
    }
    if (focusedRow?.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  // Replacing a list's lines drops the focus inside them; give it back to the same control.
  replaceKeepingFocus(container, children) {
    const focused = document.activeElement;
    const inside = Boolean(focused && children.some(child => child.contains?.(focused)));
    container.replaceChildren(...children);
    if (inside && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  createAgentGroup(group) {
    const section = document.createElement('section');
    section.className = 'marketplace-group';
    section.dataset.agentGroup = group.key;
    const heading = document.createElement('h3');
    heading.className = 'marketplace-group-heading';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'marketplace-group-toggle';
    toggle.dataset.agentGroupToggle = group.key;
    toggle.setAttribute('aria-controls', `marketplaceGroup-${group.key}`);
    const arrow = document.createElement('span');
    arrow.className = 'marketplace-group-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '›';
    const title = document.createElement('span');
    title.textContent = group.title;
    const count = document.createElement('span');
    count.className = 'marketplace-group-count';
    toggle.append(arrow, title, count);
    heading.append(toggle);
    if (group.hint) {
      const hint = document.createElement('span');
      hint.className = 'marketplace-group-hint';
      hint.textContent = group.hint;
      heading.append(hint);
    }
    const list = document.createElement('div');
    list.className = 'marketplace-group-rows';
    list.id = `marketplaceGroup-${group.key}`;
    section.append(heading, list);
    this.agentGroupEls?.set(group.key, section);
    return section;
  }

  renderGroupState(key) {
    const section = this.agentGroupEls?.get(key);
    if (!section) return;
    // A search shows every match, whatever was collapsed before.
    const expanded = Boolean(this.state.agentSearchQuery) || this.state.collapsedGroups?.[key] !== true;
    section.querySelector('[data-agent-group-toggle]').setAttribute('aria-expanded', expanded ? 'true' : 'false');
    section.querySelector('.marketplace-group-rows').hidden = !expanded;
  }

  createAgentRow(agent, repository) {
    const canManage = this.canManageMarketplace();
    const agentRef = this.agentRefOf(agent);
    const displayName = this.getAgentDisplayName(agent);
    const row = document.createElement('article');
    row.className = 'marketplace-row marketplace-agent-row';
    row.dataset.marketplaceAgentRef = agent.ref;
    row.setAttribute('aria-label', displayName);

    const identity = document.createElement('div');
    identity.className = 'marketplace-identity';
    const title = document.createElement('div');
    title.className = 'marketplace-title';
    const name = document.createElement('span');
    name.className = 'marketplace-agent-name';
    name.textContent = displayName;
    const alias = document.createElement('span');
    alias.className = 'marketplace-agent-alias';
    alias.hidden = true;
    title.append(name, alias);
    const repositoryName = repository?.displayName || marketplaceAgentRepositoryName(agent) || '(No repository)';
    const description = document.createElement('div');
    description.className = 'marketplace-description';
    const repoLabel = document.createElement('span');
    repoLabel.className = 'marketplace-agent-repo';
    repoLabel.textContent = repositoryName;
    description.append(repoLabel);
    if (agent.about) {
      const about = document.createElement('span');
      about.className = 'marketplace-agent-about';
      about.textContent = agent.about;
      about.title = agent.about;
      description.append(about);
    }
    identity.append(title, description);

    const status = document.createElement('span');
    this.updateAgentStatusElement(status, agent);

    const controls = document.createElement('div');
    controls.className = 'marketplace-agent-controls';

    const modes = Array.isArray(agent.enableModes) && agent.enableModes.length
      ? agent.enableModes
      : ['isolated', 'global', 'devel'];
    const currentMode = modes.includes(agent.enableMode) ? agent.enableMode : modes[0];
    const modeSelect = document.createElement('select');
    modeSelect.className = 'form-input marketplace-enable-mode';
    modeSelect.dataset.enableModeFor = agent.ref;
    modeSelect.name = 'enableMode';
    modeSelect.setAttribute('aria-label', `Runtime mode for ${displayName}`);
    modeSelect.disabled = this.state.busy || this.state.agentMutationBusyRef === agent.ref || !canManage || agent.active;
    for (const mode of modes) {
      const option = document.createElement('option');
      option.value = mode;
      option.textContent = mode;
      option.selected = mode === currentMode;
      modeSelect.append(option);
    }
    controls.append(modeSelect);

    const actions = document.createElement('div');
    actions.className = 'marketplace-agent-actions';
    this.createActionButtons(actions, agent);
    if (canManage) {
      const settingsItem = this.getAgentSettingsItem(agent);
      const settingsSlot = document.createElement('div');
      settingsSlot.className = 'marketplace-agent-settings-slot';
      if (settingsItem) {
        const settingsButton = document.createElement('button');
        settingsButton.type = 'button';
        settingsButton.className = 'gray-button marketplace-action marketplace-agent-settings';
        settingsButton.dataset.agentSettingsKey = settingsItem.key;
        this.updateAgentSettingsButton(settingsButton, agent);
        settingsButton.textContent = 'Configure';
        settingsSlot.append(settingsButton);
      }

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `gray-button marketplace-action marketplace-agent-toggle${agent.active ? ' active' : ''}`;
      toggle.dataset.agentRef = agent.ref;
      toggle.dataset.active = agent.active ? 'true' : 'false';
      toggle.dataset.enableMode = currentMode;
      toggle.textContent = agent.active ? 'Disable' : 'Enable';
      controls.append(settingsSlot, actions, toggle);
    } else {
      controls.append(actions);
    }

    const reason = document.createElement('p');
    reason.className = 'marketplace-agent-reason';
    reason.hidden = true;
    const note = document.createElement('p');
    note.className = 'marketplace-agent-note';
    note.setAttribute('role', 'status');
    note.hidden = true;
    const instances = document.createElement('div');
    instances.className = 'marketplace-agent-instances';
    instances.hidden = true;

    row.append(identity, status, controls, reason, note, instances);
    return row;
  }
}
