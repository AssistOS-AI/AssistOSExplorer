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
  updateMarketplaceCheckout
} from '/explorer/services/infrastructure/marketplaceUpdate.js';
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
    agentCheckout,
    agentSyncState,
    agentConfigureReason,
    agentGroupKey,
    agentInstanceLabel,
    agentInstances,
    agentLastAction,
    agentLifecycleStatus,
    agentMatchesQuery,
    agentOperational,
    agentStatusPresentation,
    instanceLastAction,
    rowReason,
} from './marketplaceAgentModel.js';

const MARKETPLACE_AGENT_STATUS_REFRESH_MS = 3000;
const MARKETPLACE_SEARCH_DELAY_MS = 200;
const REPOSITORY_GROUPS = Object.freeze([
  Object.freeze({key: 'installed', title: 'Installed'}),
  Object.freeze({key: 'available', title: 'Available'})
]);
// Notes belong to one instance, named by its key (see agentInstances), or to the agent as a whole.
// `*` is not a valid alias.
const AGENT_SCOPE = '*';
const noteKey = (agentRef, scope) => `${agentRef}\n${scope}`;
// Disable of one instance is not an action of the Restart and Reinstall family: it stays available in production.
const DISABLE_INSTANCE = Object.freeze({action: 'disable_agent', label: 'Disable', pending: 'Disabling…'});
const STALE_INSTANCE = 'This instance changed after the row was drawn, so nothing was sent. Check the row and try again.';
const MANAGEMENT_LOST = 'Marketplace management access was removed, so the agent settings were closed.';
// A 403 that is not a loss of management: a missing or stale proof or origin is renewed by the next request,
// and production, an unsupported action or an agent caller refuse the request, not the administrator.
const NOT_A_LOSS = new Set([
  'csrf_invalid', 'browser_csrf_invalid', 'control_origin_required', 'browser_origin_required',
  'disabled_in_production', 'agent_action_forbidden', 'stable_identity_required', 'user_delegation_unsupported',
]);
const REFRESH_AFTER_MUTATION_MS = 10_000;
const FOCUSABLE_CONTROLS = ['[data-agent-action]', '[data-agent-disable]', '[data-agent-ref]', '[data-agent-settings-key]', '[data-enable-mode-for]'];
const elementsWithin = (root) => FOCUSABLE_CONTROLS.flatMap(selector => Array.from(root?.querySelectorAll?.(selector) || []));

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
      agentMutationKey: '',
      noticeDismissed: false,
      agentNotes: {}
    };
    this.agentRows = new Map();
    this.agentGroupEls = new Map();
    this.agentsSnapshotStale = false;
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
    this.agentUpdateController?.abort();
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
    this.leaveSyncView();
    this.state.activeTab = tab === 'repos' ? 'repos' : 'agents';
    this.renderTabs();
    if (this.state.activeTab === 'agents' && this.agentsSnapshotStale) {
      void this.refreshAgentStatuses();
    }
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
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), { status: response.status, code: data?.error });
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
          if (this.isManagementLoss(error)) this.revokeManagement(error);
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
    fetchOptions.signal = options.signal;

    const sendRequest = async () => {
      const proof = await fetchMarketplaceProof();
      options.signal?.throwIfAborted();
      options.beforeSend?.();
      delete fetchOptions.headers['x-ploinky-csrf-token'];
      delete fetchOptions.headers['x-ploinky-browser-csrf-token'];
      fetchOptions.headers[proof.header] = proof.csrfToken;
      const response = await fetch(`/api/marketplace/${resource}`, fetchOptions);
      const data = await response.json().catch(() => ({}));
      return { response, data };
    };

    let { response, data } = await sendRequest();
    if (actionBody.action !== 'sync_code' && response.status === 403 && ['csrf_invalid', 'browser_csrf_invalid'].includes(data?.error)) {
      ({ response, data } = await sendRequest());
    }
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), {status: response.status, code: data?.error});
    }
    return options.raw === true ? data : data.marketplace;
  }

  async loadMarketplace() {
    const controller = new AbortController();
    this.marketplaceLoadController = controller;
    const ui = globalThis.assistOS?.UI;
    const loading = ui?.showLoading?.();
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
      ui?.hideLoading?.(loading);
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
      repositories: repositories.map(({name, displayName, workspacePath, url, description, kind, installed, syncSource}) => ({name, displayName, workspacePath, url, description, kind, installed, syncSource})),
      agents: agents.map(({ref, repo, name, about, enableModes}) => ({ref, repo, name, about, enableModes})),
    });
  }

  // Which instances every agent lists. A change of it can change which rows a search matches and
  // what the buttons of a row stand for.
  instanceMembership(marketplace) {
    return JSON.stringify(getVisibleMarketplaceCatalog(marketplace).agents.map(agent => [
      this.agentRefOf(agent), agentInstances(agent).map(item => item.key),
    ]));
  }

  applyMarketplaceSnapshot(marketplace) {
    const structureChanged = this.marketplaceStructure(this.state.marketplace) !== this.marketplaceStructure(marketplace);
    const membershipChanged = !structureChanged && this.instanceMembership(this.state.marketplace) !== this.instanceMembership(marketplace);
    this.state.marketplace = marketplace;
    if (this.pendingSyncConfirm) {
      const current = agentSyncState(this.catalogAgent(this.pendingSyncAgent), marketplace);
      if (!current.available || current.name !== this.pendingSyncRepo || current.sourceId !== this.pendingSyncSource) this.pendingSyncConfirm(false);
    }
    this.pruneAgentNotes();
    // The settings of an agent are for administrators: they close with the permission.
    const closed = this.detailsOpen() && !this.canManageMarketplace() ? this.closeDetails() : null;
    if (closed) this.setStatus(MANAGEMENT_LOST, 'error');
    if (structureChanged) {
      this.renderState();
      if (closed) this.restoreSettingsFocus(closed);
      return;
    }
    if (membershipChanged) this.renderAgents();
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
    if (closed) this.restoreSettingsFocus(closed);
  }

  // Notes of instances that are no longer listed are over. A note of the agent as a whole stays while the
  // agent is listed, and the note of an action that is still pending stays until that action ends.
  pruneAgentNotes() {
    const notes = Object.entries(this.state.agentNotes || {});
    if (!notes.length) return;
    const agents = new Map(getVisibleMarketplaceCatalog(this.state.marketplace).agents.map(agent => [this.agentRefOf(agent), agent]));
    this.state.agentNotes = Object.fromEntries(notes.filter(([, note]) => {
      if (note.type === 'pending') return true;
      const agent = agents.get(note.agentRef);
      return Boolean(agent) && (note.scope === AGENT_SCOPE || agentInstances(agent).some(item => item.key === note.scope));
    }));
  }

  mergeMarketplaceSnapshot(partial) {
    if (!partial) return;
    if (Array.isArray(partial.agents)) this.agentsSnapshotStale = false;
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

    const found = row.querySelector('[data-agent-ref]');
    const toggle = found ? this.bindToggle(row, found, agent) : null;
    if (toggle) {
      toggle.dataset.active = agent.active ? 'true' : 'false';
      toggle.classList.toggle('active', agent.active === true);
      const toggling = this.state.agentMutationBusyRef === agentRef && !this.state.agentMutationAction;
      toggle.textContent = toggling
        ? `${this.state.agentMutationVerb || (agent.active ? 'Disabling' : 'Enabling')}...`
        : (agent.active ? 'Disable' : 'Enable');
      // With several instances each line has its own Disable: this one would not say which to disable.
      toggle.hidden = agent.active === true && agentInstances(agent).length > 1;
    }
    this.updateAgentInstances(row, agent);
  }

  instanceIdentity(agentRef, instance) {
    return instance ? [agentRef, instance.key].join('\n') : '';
  }

  // A button is built for one logical instance of one agent and keeps that identity.
  stampBinding(button, agentRef, instance) {
    Object.assign(button.dataset, {
      agentTarget: agentRef,
      agentAlias: instance?.alias || '',
      agentInstanceKey: instance ? instance.key : '',
      agentBound: instance ? 'true' : 'false',
    });
  }

  // The instance a button was built for, if the catalog still lists it with the same identity. A button
  // that was built for none is valid only while the agent lists none.
  resolveBound(agent, dataset = {}) {
    // An agent that is not enabled has no instance to retarget: the action explains why it is unavailable.
    if (agent?.active !== true) return {ok: true, instance: null};
    const instances = agentInstances(agent);
    if (dataset.agentBound !== 'true') return {ok: instances.length === 0, instance: null};
    const instance = instances.find(item => item.key === (dataset.agentInstanceKey || ''));
    const same = Boolean(instance) && instance.alias === (dataset.agentAlias || '');
    return {ok: same, instance: same ? instance : null};
  }

  singleInstance(agent) {
    const instances = agentInstances(agent);
    return instances.length === 1 ? instances[0] : null;
  }

  // The row toggle disables the one instance of its agent. When that instance is another one, the
  // button is a new element, so a press that began on the old one cannot reach the new one.
  bindToggle(row, toggle, agent) {
    // It keeps the identity it last stood for while its agent is disabled.
    if (agent?.active !== true) return toggle;
    const agentRef = this.agentRefOf(agent);
    const single = this.singleInstance(agent);
    const identity = this.instanceIdentity(agentRef, single);
    const prior = toggle.dataset.instanceIdentity || '';
    let current = toggle;
    if (identity && prior && identity !== prior && toggle.parentNode?.replaceChildren) {
      const hadFocus = globalThis.document?.activeElement === toggle;
      current = this.createToggleButton(agent, toggle.dataset.enableMode);
      toggle.parentNode.replaceChildren(current);
      if (hadFocus) this.focusRowFallback(row);
    }
    if (single) {
      this.stampBinding(current, agentRef, single);
      current.dataset.instanceIdentity = identity;
    } else if (!agentInstances(agent).length) {
      this.stampBinding(current, agentRef, null);
    }
    return current;
  }

  // The buttons of a row with one instance carry its identity. They keep it while the instance is
  // listed, and are replaced when it is another one. Several instances each get a line of their own.
  bindActions(row, actions, agent, single) {
    const agentRef = this.agentRefOf(agent);
    const identity = this.instanceIdentity(agentRef, single);
    const prior = actions.dataset.instanceIdentity || '';
    if (identity && prior && identity !== prior) {
      const hadFocus = actions.contains?.(globalThis.document?.activeElement);
      actions.replaceChildren();
      this.createActionButtons(actions, agent, single);
      if (hadFocus) this.focusRowFallback(row);
    } else {
      for (const button of actions.querySelectorAll?.('[data-agent-action]') || []) {
        if (button.dataset.agentBound !== 'true' && single) this.stampBinding(button, agentRef, single);
      }
    }
    if (identity) actions.dataset.instanceIdentity = identity;
  }

  // Lifecycle actions target one instance. An agent with one instance carries the buttons in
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
    if (!several) this.bindActions(row, actions, agent, single);
    const states = several ? [] : this.updateActionButtons(actions, agent, single);
    const sync = row.querySelector('.marketplace-action-sync');
    if (sync) {
      const state = agentSyncState(agent, this.state.marketplace);
      this.updateActionButton(sync, agent, state, 'Sync Code', 'Syncing…',
        state.sourceId === undefined ? 'This version of Ploinky can pull changes for the whole repository only in a clean workspace checkout.' : 'Pull changes for the whole repository. Choose Restart or Reinstall separately.');
      states.push(state);
    }
    const reason = row.querySelector('.marketplace-agent-reason');
    if (reason) {
      reason.textContent = this.canManageMarketplace() ? rowReason(states) : '';
      reason.hidden = !reason.textContent;
    }
    // The row shows the notes of the agent as a whole, of its only instance, and of an action whose
    // instance is not listed (yet). The notes of an instance line are shown on that line.
    const listed = new Set(instances.map(instance => instance.key));
    this.updateRowNote(row.querySelector('.marketplace-agent-note'), agentRef, this.latestNote(agentRef, note => note.scope === AGENT_SCOPE
      || (single && note.scope === single.key) || (note.type === 'pending' && !listed.has(note.scope))), states);

    // Who last restarted or reinstalled the agent: on the row for one instance, on each line for several.
    this.updateLastAction(row.querySelector('.marketplace-agent-last-action'), agentLastAction(agent));

    list.hidden = !several;
    const existing = new Map(Array.from(list.children).map(line => [line.dataset.agentInstanceIdentity, line]));
    const lines = several ? instances.map(instance => {
      const line = existing.get(this.instanceIdentity(agentRef, instance)) || this.createInstanceLine(agent, instance);
      this.updateInstanceLine(line, agent, instance);
      return line;
    }) : [];
    if (lines.length !== list.children.length || lines.some((line, index) => list.children[index] !== line)) {
      this.replaceKeepingFocus(list, lines, () => this.focusRowFallback(row));
    }
  }

  createInstanceLine(agent, instance) {
    const agentRef = this.agentRefOf(agent);
    const line = document.createElement('div');
    line.className = 'marketplace-agent-instance';
    line.dataset.agentInstanceKey = instance.key;
    line.dataset.agentInstanceAlias = instance.alias;
    line.dataset.agentInstanceIdentity = this.instanceIdentity(agentRef, instance);
    line.setAttribute('role', 'group');
    const name = document.createElement('div');
    name.className = 'marketplace-agent-instance-name';
    const label = document.createElement('span');
    label.className = 'marketplace-agent-instance-label';
    label.textContent = agentInstanceLabel(instance);
    // Records that share an alias are told apart by their container, or by their place in the list.
    const detail = document.createElement('span');
    detail.className = 'marketplace-agent-instance-id';
    detail.hidden = !instance.duplicate;
    detail.textContent = instance.duplicate ? (instance.containerName || `record ${instance.ordinal}`) : '';
    name.append(label, detail);
    const status = document.createElement('span');
    status.className = 'marketplace-instance-status';
    const actions = document.createElement('div');
    actions.className = 'marketplace-agent-actions';
    const note = document.createElement('p');
    note.className = 'marketplace-agent-note';
    note.setAttribute('role', 'status');
    const reason = document.createElement('p');
    reason.className = 'marketplace-agent-reason';
    line.append(name, status, actions, reason, note, this.createLastAction());
    this.createActionButtons(actions, agent, instance);
    if (this.canManageMarketplace()) actions.append(this.createInstanceDisable(agent, instance));
    return line;
  }

  // What names one instance to a person: its alias or "Default instance", and its container if records share the alias.
  instanceName(instance) {
    const label = agentInstanceLabel(instance);
    if (!instance.duplicate) return label;
    return `${label} (${instance.containerName || `record ${instance.ordinal}`})`;
  }

  createInstanceDisable(agent, instance) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gray-button marketplace-action marketplace-agent-instance-disable';
    button.dataset.agentDisable = 'true';
    this.stampBinding(button, this.agentRefOf(agent), instance);
    button.textContent = DISABLE_INSTANCE.label;
    button.setAttribute('aria-label', `Disable ${this.instanceName(instance)} of ${this.getAgentDisplayName(agent)}`);
    return button;
  }

  updateInstanceLine(line, agent, instance) {
    // Whether a record shares its alias with another changes when records come and go.
    const detail = line.querySelector('.marketplace-agent-instance-id');
    if (detail) {
      detail.hidden = !instance.duplicate;
      detail.textContent = instance.duplicate ? (instance.containerName || `record ${instance.ordinal}`) : '';
    }
    line.setAttribute('aria-label', `${this.getAgentDisplayName(agent)}, ${this.instanceName(instance)}`);
    const status = line.querySelector('.marketplace-instance-status');
    const presentation = agentStatusPresentation(instance);
    status.className = `marketplace-instance-status marketplace-agent-state ${presentation.status}`;
    status.textContent = presentation.label;
    if (presentation.detail) status.title = presentation.detail;
    else status.removeAttribute('title');
    const states = this.updateActionButtons(line.querySelector('.marketplace-agent-actions'), agent, instance);
    const disable = line.querySelector('[data-agent-disable]');
    if (disable) {
      const agentRef = this.agentRefOf(agent);
      const own = this.state.agentMutationBusyRef === agentRef && this.state.agentMutationAction === DISABLE_INSTANCE.action
        && this.state.agentMutationKey === instance.key;
      disable.textContent = own ? DISABLE_INSTANCE.pending : DISABLE_INSTANCE.label;
      disable.setAttribute('aria-label', `Disable ${this.instanceName(instance)} of ${this.getAgentDisplayName(agent)}`);
      disable.setAttribute('aria-busy', own ? 'true' : 'false');
      disable.setAttribute('aria-disabled', this.state.busy === true || Boolean(this.state.agentMutationBusyRef) ? 'true' : 'false');
    }
    const reason = line.querySelector('.marketplace-agent-reason');
    reason.textContent = this.canManageMarketplace() ? rowReason(states) : '';
    reason.hidden = !reason.textContent;
    const agentRef = this.agentRefOf(agent);
    this.updateRowNote(line.querySelector('.marketplace-agent-note'), agentRef, this.latestNote(agentRef, note => note.scope === instance.key), states);
    this.updateLastAction(line.querySelector('.marketplace-agent-last-action'), instanceLastAction(instance));
  }

  // The record of the last Restart or Reinstall is plain text below the row: not a live region, so a poll
  // that repeats it announces nothing, and it holds no control, so it never takes the focus.
  createLastAction() {
    const element = document.createElement('p');
    element.className = 'marketplace-agent-last-action';
    element.hidden = true;
    return element;
  }

  updateLastAction(element, text) {
    if (!element) return;
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  }

  createActionButtons(container, agent, instance = null) {
    if (!this.canManageMarketplace()) return;
    const agentRef = this.agentRefOf(agent);
    for (const [action, definition] of Object.entries(AGENT_ACTIONS)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `gray-button marketplace-action marketplace-action-${definition.field}`;
      button.dataset.agentAction = action;
      this.stampBinding(button, agentRef, instance);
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
      const state = agentActionState(action, agent, instance, this.state.marketplace?.permissions);
      this.updateActionButton(button, agent, state, definition.label, definition.pending, definition.hint);
      states.push(state);
    }
    return states;
  }

  updateActionButton(button, agent, state, label, pending, hint) {
    const own = (this.state.agentMutationBusyRef === this.agentRefOf(agent) || (button.dataset.agentAction === 'sync_code' && this.state.agentMutationAction === 'sync_code' && agent.repo === this.state.syncRepo))
      && this.state.agentMutationAction === button.dataset.agentAction && this.state.agentMutationKey === (button.dataset.agentInstanceKey || '');
    const blocked = this.state.busy === true || Boolean(this.state.agentMutationBusyRef);
    button.dataset.agentActionAvailable = state.available ? 'true' : 'false';
    button.textContent = own || state.pending ? pending : label;
    button.setAttribute('aria-disabled', state.available && !blocked ? 'false' : 'true');
    button.setAttribute('aria-busy', own || state.pending ? 'true' : 'false');
    button.title = state.available ? hint : state.reason;
  }

  latestNote(agentRef, matches) {
    return Object.values(this.state.agentNotes || {})
      .filter(note => note.agentRef === agentRef && matches(note))
      .sort((left, right) => right.sequence - left.sequence)[0] || null;
  }

  // Clear a stale explanation even if a different action is still unavailable.
  updateRowNote(element, agentRef, latest, states) {
    if (!element) return;
    const blocked = this.state.busy === true || Boolean(this.state.agentMutationBusyRef);
    const note = latest?.type === 'info' && !latest.persist && !blocked && states.length
      && !states.some(state => state.reason === latest.text) ? null : latest;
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
    element.onkeydown = null;
    if (note?.type === 'confirm') {
      const decide = value => {
        if (this.pendingSyncConfirm !== note.confirm || this.agentRow(agentRef)?.querySelector('.marketplace-agent-note') !== element) return;
        const focused = element.contains(globalThis.document?.activeElement);
        note.confirm(value);
        if (focused && !this.unloaded) this.agentRow(agentRef)?.querySelector('.marketplace-action-sync')?.focus?.();
      };
      element.onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); decide(false); } };
      for (const [label, value] of [['Stash & Sync', true], ['Cancel', false]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'gray-button';
        button.textContent = label;
        if (!value) button.dataset.syncCancel = 'true';
        button.addEventListener('click', () => decide(value));
        element.append(button);
      }
      return;
    }
    if (note?.type !== 'error' && note?.type !== 'info') return;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'marketplace-status-dismiss';
    dismiss.dataset.dismissNote = key;
    dismiss.setAttribute('aria-label', note.type === 'error' ? 'Dismiss error' : 'Dismiss note');
    dismiss.textContent = 'Dismiss';
    element.append(dismiss);
  }

  setAgentNote(agentRef, scope, type, text, options = {}) {
    const notes = { ...(this.state.agentNotes || {}) };
    const key = noteKey(agentRef, scope);
    this.noteSequence = (this.noteSequence || 0) + 1;
    if (text) notes[key] = { agentRef, scope, type, text, sequence: this.noteSequence, ...options };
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
    this.leaveSyncView();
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
    let refreshAgents = false;
    try {
      const response = await this.requestMarketplace({
        action: 'install_repo',
        url,
        ...(name ? { name } : {}),
        ...(branch ? { branch } : {})
      }, { raw: true });
      const snapshot = response?.marketplace || response;
      this.mergeMarketplaceSnapshot(snapshot);
      if (!Array.isArray(snapshot?.agents)) {
        this.agentsSnapshotStale = true;
        refreshAgents = true;
      }
      this.repoNameInput.value = '';
      this.repoUrlInput.value = '';
      this.repoBranchInput.value = '';
      const result = response?.result || {};
      this.setStatus(`${result.name || name || url} installed.`);
    } catch (error) {
      if (this.isManagementLoss(error)) this.revokeManagement(error);
      else this.setStatus(error?.message || 'Failed to install repository.', 'error');
    } finally {
      this.state.busy = false;
      this.renderState();
      if (refreshAgents) void this.refreshAgentStatuses();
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
      const line = Array.from(row?.querySelectorAll?.('[data-agent-instance-identity]') || [])
        .find(candidate => candidate.dataset.agentInstanceKey === scope);
      this.setAgentNote(agentRef, scope, '', '');
      // The focus goes to the same instance, or to the row when the note was the agent's.
      const target = line ? line.querySelector?.('[data-agent-action]') : (scope === AGENT_SCOPE ? row?.querySelector?.('[data-agent-ref]') : null);
      target?.focus?.();
      if (!target || globalThis.document?.activeElement !== target) this.focusRowFallback(row);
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
      await this.runAgentAction(actionButton.dataset.agentAction, actionButton.dataset.agentTarget, actionButton.dataset);
      return;
    }

    const disableButton = event.target?.closest?.('[data-agent-disable]');
    if (disableButton) {
      await this.disableInstance(disableButton.dataset.agentTarget, disableButton.dataset);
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

    let instance = null;
    if (active) {
      const agent = this.catalogAgent(agentRef);
      if (agentInstances(agent).length > 1) {
        this.setAgentNote(agentRef, AGENT_SCOPE, 'info', 'This agent has several instances. Disable the one you mean on its own line.', {persist: true});
        return;
      }
      const resolved = this.resolveBound(agent, button.dataset);
      if (!resolved.ok) {
        this.setAgentNote(agentRef, AGENT_SCOPE, 'info', STALE_INSTANCE, {persist: true});
        return;
      }
      instance = resolved.instance;
    } else if (this.catalogAgent(agentRef)?.active === true) {
      this.setAgentNote(agentRef, AGENT_SCOPE, 'info', STALE_INSTANCE, {persist: true});
      return;
    }
    // Whatever instance this Enable creates is the one this button stands for next.
    if (!active) delete button.dataset.instanceIdentity;
    const verb = active ? 'Disabling' : 'Enabling';
    await this.mutateAgent({
      agentRef, verb,
      body: {
        action: active ? 'disable_agent' : 'enable_agent',
        agentRef,
        ...(active && instance?.containerName ? { instance: instance.containerName } : {}),
        ...(!active ? { mode } : {})
      },
      sending: `${verb}…`,
      accepted: 'Enable accepted. Waiting for Ploinky to finish…',
      done: active ? 'Disabled.' : 'Enabled.',
      failure: 'Failed to update agent.'
    });
  };

  catalogAgent(agentRef) {
    return getVisibleMarketplaceCatalog(this.state.marketplace).agents.find(item => this.agentRefOf(item) === agentRef);
  }

  async runAgentAction(action, agentRef, bound = {}) {
    if (this.unloaded || (action !== 'sync_code' && !Object.hasOwn(AGENT_ACTIONS, action))) return;
    if (this.state.busy || this.state.agentMutationBusyRef) {
      if (this.pendingSyncConfirm && agentRef === this.pendingSyncAgent) return;
      if (agentRef && this.state.agentMutationBusyRef) {
        const scope = bound.agentBound === 'true' ? bound.agentInstanceKey : AGENT_SCOPE;
        const singleRow = agentInstances(this.catalogAgent(agentRef)).length <= 1;
        const existing = this.latestNote(agentRef, note => (singleRow || note.scope === scope)
          && (note.type === 'error' || note.type === 'pending' || note.type === 'confirm'));
        if (!existing) this.setAgentNote(agentRef, scope, 'info',
          'Another agent change is in progress. Wait for it to finish before starting another.', {busyHint: true});
      }
      return;
    }
    const agent = this.catalogAgent(agentRef);
    if (action === 'sync_code') {
      const state = agentSyncState(agent, this.state.marketplace);
      if (!state.available || state.checkout !== bound.checkout || (state.sourceId ?? '') !== bound.sourceId || (state.sourceId === undefined ? 'true' : 'false') !== bound.sourceLegacy) {
        this.setAgentNote(agentRef, AGENT_SCOPE, 'info', state.reason || 'The checkout changed. Check the row and try again.', {persist: state.available});
        return;
      }
      await this.mutateAgent({
        agentRef, action, checkout: state.checkout, sourceId: state.sourceId, repoName: state.name,
        sending: 'Checking the repository…', failure: 'Could not sync code.',
      });
      return;
    }
    const definition = AGENT_ACTIONS[action];
    const resolved = this.resolveBound(agent, bound);
    if (!resolved.ok) {
      this.setAgentNote(agentRef, AGENT_SCOPE, 'info', STALE_INSTANCE, {persist: true});
      return;
    }
    const instance = resolved.instance;
    const state = agentActionState(action, agent, instance, this.state.marketplace?.permissions);
    if (!state.available) {
      this.setAgentNote(agentRef, instance ? instance.key : AGENT_SCOPE, 'info', state.reason);
      return;
    }
    const alias = instance?.alias || '';
    await this.mutateAgent({
      agentRef, alias, instanceKey: instance?.key || '', instanceName: instance ? this.instanceName(instance) : '', action, verb: definition.pending,
      body: { action, agentRef, ...(alias ? { alias } : {}) },
      sending: `Sending the ${definition.noun} request…`,
      accepted: `${definition.label} accepted. Waiting for Ploinky to finish…`,
      done: definition.done,
      failure: `${definition.label} failed.`
    });
  }

  // Polling normally reads only agents. Recheck the checkout assignment before contacting Git.
  async syncAgentCode(agentRef, checkout, sourceId, repoName) {
    this.invalidateAgentStatusRefresh();
    this.agentUpdateController = new AbortController();
    const {signal} = this.agentUpdateController;
    const viewRevision = this.syncViewRevision || 0;
    try {
      const fresh = await this.requestMarketplace(null, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(REFRESH_AFTER_MUTATION_MS)]),
      });
      signal.throwIfAborted();
      if (!Array.isArray(fresh?.repositories) || !Array.isArray(fresh?.agents)) {
        throw new Error('Could not verify the agent and repository.');
      }
      this.applyMarketplaceSnapshot(fresh);
      const state = agentSyncState(this.catalogAgent(agentRef), fresh);
      if (!state.available || state.checkout !== checkout || state.sourceId !== sourceId || state.name !== repoName) {
        throw new Error(state.reason || 'The checkout changed. Check the row and try again.');
      }
      if (sourceId !== undefined) {
        const body = {action: 'sync_code', name: repoName, sourceId};
        let response = await this.requestMarketplace(body, {raw: true, signal});
        signal.throwIfAborted();
        let result = response?.result;
        if (response?.ok !== true || response.action !== 'sync_code' || result?.name !== repoName) throw new Error('Invalid sync response. Refresh Marketplace and try again.');
        if (result.status === 'stash_required') {
          if (!Number.isSafeInteger(result.incoming) || result.incoming < 1 || typeof result.branch !== 'string' || !result.branch || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.confirmation || '')) throw new Error('Invalid sync response. Refresh Marketplace and try again.');
          const current = agentSyncState(this.catalogAgent(agentRef), this.state.marketplace);
          if ((this.syncViewRevision || 0) !== viewRevision || !current.available || current.name !== repoName || current.sourceId !== sourceId || !this.agentRow(agentRef)) return 'Sync cancelled.';
          this.expandGroup(agentGroupKey(this.catalogAgent(agentRef)));
          const consent = await this.confirmSync(agentRef, repoName, sourceId, result, signal);
          signal.throwIfAborted();
          if (!consent) return 'Sync cancelled.';
          const latest = await this.requestMarketplace(null, {signal});
          signal.throwIfAborted();
          this.applyMarketplaceSnapshot(latest);
          const confirmed = agentSyncState(this.catalogAgent(agentRef), latest);
          if (!confirmed.available || confirmed.name !== repoName || confirmed.sourceId !== sourceId) throw new Error('Repository access changed. Refresh Marketplace and try again.');
          response = await this.requestMarketplace({...body, confirmation: result.confirmation}, {raw: true, signal, beforeSend: () => {
            if ((this.syncViewRevision || 0) !== viewRevision) throw new Error('Sync cancelled.');
          }});
          signal.throwIfAborted();
          result = response?.result;
        }
        if (response?.ok !== true || response.action !== 'sync_code' || result?.name !== repoName || !['updated', 'current'].includes(result.status)) throw new Error('Invalid sync response. Refresh Marketplace and try again.');
        return (result.status === 'updated' ? 'Code updated.' : 'Code already up to date.') + (result.restored ? ' Your local changes were restored.' : '') + (result.stashKept ? ' A backup stash was retained. Review it in Git.' : '');
      }
      return await updateMarketplaceCheckout(checkout, signal,
        text => this.setAgentNote(agentRef, AGENT_SCOPE, 'pending', text));
    } finally {
      this.agentUpdateController = null;
    }
  }

  leaveSyncView() {
    this.syncViewRevision = (this.syncViewRevision || 0) + 1;
    this.pendingSyncConfirm?.(false);
  }

  confirmSync(agentRef, repoName, sourceId, result, signal) {
    return new Promise(resolve => {
      const finish = value => {
        if (this.pendingSyncConfirm !== finish) return;
        this.pendingSyncConfirm = null;
        signal.removeEventListener('abort', abort);
        this.setAgentNote(agentRef, AGENT_SCOPE, 'pending', value ? 'Syncing repository…' : 'Sync cancelled.');
        resolve(value);
      };
      this.pendingSyncConfirm = finish;
      this.pendingSyncAgent = agentRef;
      this.pendingSyncRepo = repoName;
      this.pendingSyncSource = sourceId;
      const abort = () => finish(false);
      signal.addEventListener('abort', abort, {once: true});
      const count = result.incoming;
      this.setAgentNote(agentRef, AGENT_SCOPE, 'confirm', `${repoName} has ${count} incoming ${count === 1 ? 'commit' : 'commits'} on ${result.branch}. Pause other edits before continuing. Sync will stash your local changes, restore them after the update and keep a backup stash.`, {confirm: finish});
      const note = this.agentRow(agentRef)?.querySelector('.marketplace-agent-note');
      note?.querySelector?.('[data-sync-cancel]')?.focus?.();
    });
  }

  // The Disable of one instance of several. Ploinky names the instance by its container.
  async disableInstance(agentRef, bound = {}) {
    if (this.state.busy || this.state.agentMutationBusyRef) return;
    const agent = this.catalogAgent(agentRef);
    const resolved = this.resolveBound(agent, bound);
    if (!resolved.ok || !resolved.instance) {
      this.setAgentNote(agentRef, AGENT_SCOPE, 'info', STALE_INSTANCE, {persist: true});
      return;
    }
    const instance = resolved.instance;
    if (!instance.containerName) {
      this.setAgentNote(agentRef, instance.key, 'info', `Ploinky did not name the container of ${this.instanceName(instance)}, so it cannot be disabled on its own from here.`, {persist: true});
      return;
    }
    await this.mutateAgent({
      agentRef, alias: instance.alias, instanceKey: instance.key, instanceName: this.instanceName(instance), action: DISABLE_INSTANCE.action,
      verb: DISABLE_INSTANCE.pending,
      body: { action: DISABLE_INSTANCE.action, agentRef, instance: instance.containerName },
      sending: 'Disabling…',
      accepted: 'Disabling…',
      done: 'Disabled.',
      failure: 'Failed to disable the instance.'
    });
  }

  // One agent mutation at a time. Its progress and outcome are shown in the agent's own row, and
  // the row's state is read from Ploinky again when it ends, whatever the outcome.
  async mutateAgent({ agentRef, alias = '', instanceKey = '', instanceName = '', action = '', verb, body, sending, accepted, done, failure, checkout, sourceId, repoName }) {
    // Outcomes and explanations of earlier actions are over. A failure stays until it is dismissed
    // or the same row, or the same instance line, starts another action.
    const scope = action && action !== 'sync_code' ? instanceKey : AGENT_SCOPE;
    const own = this.catalogAgent(agentRef);
    const lines = agentInstances(own).length > 1 ? agentInstances(own).map(instance => instance.key) : [];
    const replaced = note => note.agentRef === agentRef && (lines.includes(scope) ? note.scope === scope : !lines.includes(note.scope));
    this.state.agentNotes = Object.fromEntries(Object.entries(this.state.agentNotes || {})
      .filter(([, note]) => note.type === 'error' && !replaced(note)));
    Object.assign(this.state, {
      agentMutationBusyRef: agentRef, agentMutationVerb: verb, agentMutationAction: action, agentMutationKey: instanceKey, syncRepo: repoName
    });
    this.setAgentNote(agentRef, scope, 'pending', sending);
    this.refreshAgentRows();
    let outcome = { type: 'success', text: done };
    try {
      if (action === 'sync_code') {
        outcome.text = await this.syncAgentCode(agentRef, checkout, sourceId, repoName);
        if (!this.unloaded) await this.refreshAgentCatalog();
      } else {
        const marketplace = await this.requestMarketplace(body, {
          onAccepted: () => { if (!this.unloaded) this.setAgentNote(agentRef, scope, 'pending', accepted); }
        });
        if (this.unloaded) return;
        this.mergeMarketplaceSnapshot(marketplace);
      }
    } catch (error) {
      if (this.unloaded) return;
      outcome = { type: 'error', text: error?.message || failure };
      if (this.isManagementLoss(error)) this.revokeManagement(error);
      await this.refreshAgentCatalog();
    } finally {
      this.state.agentNotes = Object.fromEntries(Object.entries(this.state.agentNotes).filter(([, note]) => !note.busyHint));
      Object.assign(this.state, {
        agentMutationBusyRef: '', agentMutationVerb: '', agentMutationAction: '', agentMutationKey: '', syncRepo: ''
      });
      if (!this.unloaded) {
        const agent = this.catalogAgent(agentRef);
        if (action === 'sync_code' && !agent) this.setStatus(`${agentRef} — ${outcome.text}`, outcome.type);
        if (agent) this.expandGroup(agentGroupKey(agent));
        // The outcome of an instance that is no longer listed is reported for the agent, naming it.
        if (scope !== AGENT_SCOPE && !agentInstances(agent).some(instance => instance.key === scope)) {
          this.setAgentNote(agentRef, scope, '', '');
          this.setAgentNote(agentRef, AGENT_SCOPE, outcome.type, `${instanceName || 'The instance'}: ${outcome.text}`);
        } else {
          this.setAgentNote(agentRef, scope, outcome.type, outcome.text);
        }
        this.refreshAgentRows();
        this.scheduleAgentStatusRefresh();
      }
    }
  }

  async refreshAgentCatalog() {
    try {
      const agents = await this.fetchMarketplaceHalf('agents', { signal: AbortSignal.timeout(REFRESH_AFTER_MUTATION_MS) });
      if (!this.unloaded) this.mergeMarketplaceSnapshot(agents);
    } catch (error) {
      // A regular poll can retry the read. Keep the outcome of the action on the row.
      if (!this.unloaded && this.isManagementLoss(error)) this.revokeManagement(error);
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
    this.leaveSyncView();
    if (!key || !this.canManageMarketplace()) return;
    if (!this.state.agentSettingsDataLoaded) {
      await this.loadAgentSettingsData();
      if (this.unloaded || !this.canManageMarketplace()) return;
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
      // Management can end while the settings load: what was built is dropped, never shown.
      if (!this.canManageMarketplace()) {
        content.replaceChildren?.();
        return;
      }
      this.settingsOpener = opener;
      this.settingsOpenerKey = key;
      this.settingsAgentRef = opener?.dataset?.agentTarget || '';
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

  detailsOpen() {
    return Boolean(this.detailsViewEl && this.listViewEl && !this.detailsViewEl.hidden);
  }

  // Shows the list again and unmounts the settings, so a component or iframe stops running.
  closeDetails() {
    if (!this.detailsOpen()) return null;
    this.detailsViewEl.hidden = true;
    this.listViewEl.hidden = false;
    this.detailsBodyEl.replaceChildren();
    const closed = {opener: this.settingsOpener, key: this.settingsOpenerKey || '', agentRef: this.settingsAgentRef || ''};
    this.settingsOpener = null;
    this.settingsOpenerKey = '';
    this.settingsAgentRef = '';
    return closed;
  }

  closeAgentSettings = () => {
    const closed = this.closeDetails();
    if (closed) this.restoreSettingsFocus(closed);
  };

  // The row may have been rebuilt while the settings were open: the focus goes to the Configure button
  // of the same agent that exists now, then to the opener if it is still on the page, then to a safe place.
  restoreSettingsFocus({opener = null, key = '', agentRef = ''} = {}) {
    const focusIfUsable = (element) => {
      if (!element || element.disabled === true || element.hidden === true) return false;
      element.focus?.({preventScroll: true});
      return globalThis.document?.activeElement === element;
    };
    const buttons = Array.from(this.agentsEl?.querySelectorAll?.('[data-agent-settings-key]') || [])
      .filter(button => button.dataset.agentSettingsKey === key && (!agentRef || !button.dataset.agentTarget || button.dataset.agentTarget === agentRef));
    if (buttons.some(focusIfUsable)) return;
    if (opener?.isConnected === true && focusIfUsable(opener)) return;
    this.focusRowFallback(agentRef ? this.agentRow(agentRef) : null);
  }

  // A row that cannot hand the focus on gets it on its name, which is focusable without being a control.
  focusRowFallback(row) {
    const target = row?.querySelector?.('.marketplace-agent-name');
    if (target) {
      target.focus?.({preventScroll: true});
      if (globalThis.document?.activeElement === target) return;
    }
    this.focusSafeFallback();
  }

  focusSafeFallback() {
    const search = this.state.activeTab === 'repos' ? this.repoSearchInput : this.agentSearchInput;
    for (const target of [search, this.agentsEl?.querySelector?.('[data-agent-group-toggle]')]) {
      if (!target) continue;
      target.focus?.({preventScroll: true});
      if (globalThis.document?.activeElement === target) return;
    }
  }

  isManagementLoss(error) {
    const status = Number(error?.status);
    return status === 401 || (status === 403 && !NOT_A_LOSS.has(String(error?.code || '')));
  }

  // Ploinky no longer lets this session manage Marketplace: the controls and the settings go, and the
  // list says why.
  revokeManagement(error) {
    this.pendingSyncConfirm?.(false);
    const closed = this.closeDetails();
    this.state.marketplace = {
      ...this.state.marketplace,
      permissions: {...this.state.marketplace?.permissions, canManage: false},
    };
    // An earlier error stays in the status line, unless it is the settings that were closed.
    if (closed || this.state.statusType !== 'error') this.setStatus(error?.message || MANAGEMENT_LOST, 'error');
    this.renderState();
    if (closed) this.restoreSettingsFocus(closed);
  }

  toggleAgentGroup(key) {
    this.leaveSyncView();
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
    let refreshAgents = false;
    try {
      const payload = installed
        ? { action: 'uninstall_repo', target: name || url }
        : { action: 'install_repo', url, ...(name ? { name } : {}) };
      const response = await this.requestMarketplace(payload, { raw: true });
      const snapshot = response?.marketplace || response;
      this.mergeMarketplaceSnapshot(snapshot);
      if (!Array.isArray(snapshot?.agents)) {
        this.agentsSnapshotStale = true;
        refreshAgents = true;
      }
      const resultName = response?.result?.name || name || url;
      this.setStatus(`${resultName} ${installed ? 'uninstalled' : 'installed'}.`);
    } catch (error) {
      if (this.isManagementLoss(error)) this.revokeManagement(error);
      else this.setStatus(error?.message || 'Failed to update repository installation.', 'error');
    } finally {
      this.state.busy = false;
      this.renderState();
      if (refreshAgents) void this.refreshAgentStatuses();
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

  // The production notice is information: it can be dismissed for this view, and it comes back when production
  // is turned off and on again.
  renderNotice() {
    if (!this.noticeEl) return;
    const production = this.state.marketplace?.permissions?.production === true && this.canManageMarketplace();
    if (!production) this.state.noticeDismissed = false;
    const visible = production && this.state.noticeDismissed !== true;
    this.noticeEl.hidden = !visible;
    if (!visible) {
      this.noticeEl.replaceChildren();
      return;
    }
    if (this.noticeEl.children?.length) return;
    const text = document.createElement('span');
    text.textContent = 'In production, Sync Code, Restart, Reinstall and repository changes are off. Use the deploy workflow.';
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'marketplace-status-dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss production notice');
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', this.dismissNotice);
    this.noticeEl.replaceChildren(text, dismiss);
  }

  dismissNotice = () => {
    this.state.noticeDismissed = true;
    this.renderNotice();
    this.focusSafeFallback();
  };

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
    this.agentsEl?.querySelectorAll?.('[data-agent-disable]')?.forEach((button) => {
      button.setAttribute('aria-disabled', busy || mutationBusy ? 'true' : 'false');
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

  // Configure opens what the agent serves on its own route: see agentOperational.
  isAgentOperational(agent) {
    return agentOperational(agent);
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
    else button.title = agentConfigureReason(agent, this.getAgentDisplayName(agent));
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
        if (this.isManagementLoss(error)) this.revokeManagement(error);
        else if (this.state.statusType !== 'error') this.setStatus(error?.message || 'Failed to refresh marketplace.', 'error');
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
    if (this.agentsEl.dataset) this.agentsEl.dataset.canManage = this.canManageMarketplace() ? 'true' : 'false';
    const saved = this.captureFocus();
    this.buildAgentRows();
    // A search started before Sync can take effect while consent is pending.
    if (this.state.agentMutationAction === 'sync_code' && !this.agentRows.has(this.state.agentMutationBusyRef)) {
      this.leaveSyncView();
    }
    this.restoreFocus(saved);
  }

  buildAgentRows() {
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

  // What a focused control stands for: the kind of control and the instance it was built for.
  focusSignature(element) {
    const data = element?.dataset;
    if (!data) return '';
    let kind = '';
    if (data.agentAction) kind = `action:${data.agentAction}`;
    else if ('agentDisable' in data) kind = 'disable';
    else if ('agentRef' in data) kind = 'toggle';
    else if (data.agentSettingsKey !== undefined) kind = `configure:${data.agentSettingsKey}`;
    else if (data.enableModeFor !== undefined) kind = 'mode';
    if (!kind) return '';
    const bound = 'agentBound' in data ? [data.agentInstanceKey, data.agentAlias, data.agentBound] : [];
    return [kind, ...bound].join('\n');
  }

  // The control that has the focus in the list, before rows are rebuilt or removed.
  captureFocus() {
    const focused = globalThis.document?.activeElement;
    if (!focused || !this.agentsEl?.contains?.(focused)) return null;
    for (const [agentRef, row] of this.agentRows || []) {
      if (row.contains?.(focused)) return {agentRef, signature: this.focusSignature(focused)};
    }
    return {agentRef: '', signature: ''};
  }

  // Gives the focus back to the same control of the same instance. If it is gone, to a safe place: never to
  // a control that stands for another instance.
  restoreFocus(saved) {
    if (!saved) return;
    const current = globalThis.document?.activeElement;
    const usable = Boolean(current && this.agentsEl?.contains?.(current) && this.isShown(current));
    if (usable && this.focusSignature(current) === saved.signature) return;
    const row = saved.agentRef ? this.agentRows?.get(saved.agentRef) : null;
    if (row && saved.signature) {
      const same = elementsWithin(row).find(element => this.focusSignature(element) === saved.signature && this.isShown(element));
      if (same) {
        same.focus?.({preventScroll: true});
        if (globalThis.document?.activeElement === same) return;
      }
    }
    if (!usable) this.focusRowFallback(row);
  }

  // A control moves between the row and an instance line when instances come and go: the copy that is
  // hidden still exists, but the browser takes the focus from it.
  isShown(element) {
    for (let node = element; node && node !== this.agentsEl; node = node.parentNode) {
      if (node.hidden === true) return false;
    }
    return true;
  }

  agentRowSignature(agent, repository) {
    return JSON.stringify([
      this.canManageMarketplace(), agent.ref, agent.repo, agent.name, agent.about, agent.enableModes,
      repository?.displayName || '', repository?.syncSource, Object.hasOwn(repository || {}, 'syncSource'), agentCheckout(agent, this.state.marketplace.repositories), this.getAgentSettingsItem(agent)?.key || '',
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

  // Replacing a list's lines drops the focus inside them: a line that stays gets it back, and when the line
  // that had it is gone, `fallback` decides where it goes.
  replaceKeepingFocus(container, children, fallback = () => {}) {
    const focused = globalThis.document?.activeElement;
    const had = Boolean(focused && container.contains?.(focused));
    const stays = Boolean(focused && children.some(child => child.contains?.(focused)));
    container.replaceChildren(...children);
    if (!had) return;
    if (stays) {
      if (globalThis.document.activeElement !== focused) focused.focus({ preventScroll: true });
    } else {
      fallback();
    }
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

  createToggleButton(agent, mode) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = `gray-button marketplace-action marketplace-agent-toggle${agent.active ? ' active' : ''}`;
    toggle.dataset.agentRef = agent.ref;
    toggle.dataset.active = agent.active ? 'true' : 'false';
    toggle.dataset.enableMode = mode;
    toggle.textContent = agent.active ? 'Disable' : 'Enable';
    return toggle;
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
    // Where the focus rests when the control that had it no longer exists.
    name.setAttribute('tabindex', '-1');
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
    this.createActionButtons(actions, agent, this.singleInstance(agent));
    if (canManage) {
      const settingsItem = this.getAgentSettingsItem(agent);
      const settingsSlot = document.createElement('div');
      settingsSlot.className = 'marketplace-agent-settings-slot';
      if (settingsItem) {
        const settingsButton = document.createElement('button');
        settingsButton.type = 'button';
        settingsButton.className = 'gray-button marketplace-action marketplace-agent-settings';
        settingsButton.dataset.agentSettingsKey = settingsItem.key;
        settingsButton.dataset.agentTarget = agentRef;
        this.updateAgentSettingsButton(settingsButton, agent);
        settingsButton.textContent = 'Configure';
        settingsSlot.append(settingsButton);
      }

      const toggleSlot = document.createElement('div');
      toggleSlot.className = 'marketplace-agent-toggle-slot';
      toggleSlot.append(this.createToggleButton(agent, currentMode));
      const sync = document.createElement('button');
      sync.type = 'button';
      sync.className = 'gray-button marketplace-action marketplace-action-sync';
      sync.dataset.agentAction = 'sync_code';
      sync.dataset.agentTarget = agentRef;
      // Bind the checkout independently of temporary unavailability during a restart.
      const legacy = !Object.hasOwn(repository || {}, 'syncSource');
      sync.dataset.checkout = legacy ? agentCheckout(agent, this.state.marketplace.repositories) : '';
      sync.dataset.sourceId = repository?.syncSource ?? '';
      sync.dataset.sourceLegacy = String(legacy);
      controls.append(settingsSlot, sync, actions, toggleSlot);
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

    row.append(identity, status, controls, reason, note, this.createLastAction(), instances);
    return row;
  }
}
