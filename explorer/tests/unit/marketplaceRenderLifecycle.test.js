import test from 'node:test';
import assert from 'node:assert/strict';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {Element, elements} from '../helpers/marketplaceDom.js';
import {
    LIFECYCLE_LABEL_MAX,
    agentLastAction,
    lifecycleSentence,
} from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceAgentModel.js';

test('Marketplace status and busy updates do not rebuild reactive child components', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    modal.state = {status: '', statusType: '', busy: false};
    let statusRenders = 0;
    let interactiveSyncs = 0;
    modal.renderStatus = () => { statusRenders += 1; };
    modal.syncInteractiveState = () => { interactiveSyncs += 1; };
    modal.renderState = () => assert.fail('status and busy updates must not rebuild Marketplace content');

    modal.setStatus('Loading marketplace...');
    modal.setBusy(true);

    assert.equal(statusRenders, 1);
    assert.equal(interactiveSyncs, 1);
    assert.equal(modal.state.status, 'Loading marketplace...');
    assert.equal(modal.state.busy, true);
});

test('Marketplace initial load performs one structural render after state settles', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    modal.state = {marketplace: null, status: 'Loading marketplace...', statusType: '', busy: false};
    modal.requestMarketplace = async () => ({permissions: {canManage: false}, repositories: [], agents: []});
    modal.renderStatus = () => {};
    modal.syncInteractiveState = () => {};
    let structuralRenders = 0;
    modal.renderState = () => { structuralRenders += 1; };

    await modal.loadMarketplace();

    assert.equal(structuralRenders, 1);
    assert.equal(modal.state.busy, false);
    assert.deepEqual(modal.state.marketplace.repositories, []);
});

test('Marketplace uses the application loader until data loading succeeds or fails', async t => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const previous = globalThis.assistOS;
    t.after(() => {
        if (previous === undefined) delete globalThis.assistOS;
        else globalThis.assistOS = previous;
    });
    const active = new Set();
    globalThis.assistOS = {UI: {
        showLoading() { const token = Symbol(); active.add(token); return token; },
        hideLoading(token) { assert.ok(active.delete(token)); },
    }};
    for (const fail of [false, true]) {
        const modal = Object.create(MarketplaceModal.prototype);
        modal.state = {};
        modal.renderStatus = modal.syncInteractiveState = modal.renderState = () => {};
        const data = Promise.withResolvers();
        modal.requestMarketplace = () => data.promise;

        const load = modal.loadMarketplace();
        assert.equal(active.size, 1);
        if (fail) data.reject(new Error('Inventory unavailable'));
        else data.resolve({permissions: {canManage: false}});
        await load;
        assert.equal(active.size, 0);
        assert.equal(modal.state.status, fail ? 'Inventory unavailable' : '');
    }
});

test('Marketplace reads omit admin proof and mutations attach a fresh proof', async (t) => {
    const originalFetch = globalThis.fetch;
    const originalProofFetcher = globalThis.__marketplaceFetchMarketplaceProof;
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProofFetcher === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProofFetcher;
    });

    let proofCalls = 0;
    const calls = [];
    globalThis.__marketplaceFetchMarketplaceProof = async () => {
        proofCalls += 1;
        return { origin: 'http://localhost:8082', header: 'x-ploinky-csrf-token', csrfToken: `v1.proof-${proofCalls}` };
    };
    globalThis.fetch = async (path, options) => {
        calls.push({
            path,
            method: options.method || 'GET',
            headers: { ...options.headers },
            body: options.body
        });
        return {
            status: 200,
            ok: true,
            json: async () => ({ ok: true, marketplace: { agents: [] } })
        };
    };

    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    await modal.requestMarketplace();
    await modal.requestMarketplace({ action: 'enable_agent', agentRef: 'legacy-agents/searchAgent' });

    assert.equal(proofCalls, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].path, '/api/marketplace/repos');
    assert.equal(calls[0].headers['x-ploinky-csrf-token'], undefined);
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].path, '/api/marketplace/agents');
    assert.equal(calls[1].headers['x-ploinky-csrf-token'], undefined);
    assert.equal(calls[2].method, 'POST');
    assert.equal(calls[2].path, '/api/marketplace/agents');
    assert.equal(calls[2].headers['x-ploinky-csrf-token'], 'v1.proof-1');
    assert.equal(calls[2].headers['Content-Type'], 'application/json');
    assert.equal(calls[2].body, JSON.stringify({ action: 'enable_agent', agentRef: 'legacy-agents/searchAgent' }));
});

test('Marketplace retries once with a new proof only after csrf_invalid', async (t) => {
    const originalFetch = globalThis.fetch;
    const originalProofFetcher = globalThis.__marketplaceFetchMarketplaceProof;
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProofFetcher === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProofFetcher;
    });

    let proofCalls = 0;
    const suppliedProofs = [];
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({
        origin: 'http://localhost:8082',
        header: 'x-ploinky-csrf-token',
        csrfToken: `v1.proof-${++proofCalls}`
    });
    globalThis.fetch = async (_path, options) => {
        suppliedProofs.push(options.headers['x-ploinky-csrf-token']);
        if (suppliedProofs.length === 1) {
            return {
                status: 403,
                ok: false,
                json: async () => ({ ok: false, error: 'csrf_invalid' })
            };
        }
        return {
            status: 200,
            ok: true,
            json: async () => ({ ok: true, marketplace: { agents: [] } })
        };
    };

    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    await modal.requestMarketplace({ action: 'enable_agent', agentRef: 'legacy-agents/searchAgent' });

    assert.equal(proofCalls, 2);
    assert.deepEqual(suppliedProofs, ['v1.proof-1', 'v1.proof-2']);
});

test('Marketplace retries once with a new proof after browser_csrf_invalid on a public host', async (t) => {
    const originalFetch = globalThis.fetch;
    const originalProofFetcher = globalThis.__marketplaceFetchMarketplaceProof;
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProofFetcher === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProofFetcher;
    });

    let proofCalls = 0;
    const suppliedProofs = [];
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({
        origin: 'https://explorer.example.test',
        header: 'x-ploinky-browser-csrf-token',
        csrfToken: `v1.proof-${++proofCalls}`
    });
    globalThis.fetch = async (_path, options) => {
        suppliedProofs.push(options.headers['x-ploinky-browser-csrf-token']);
        if (suppliedProofs.length === 1) {
            return {
                status: 403,
                ok: false,
                json: async () => ({ ok: false, error: 'browser_csrf_invalid' })
            };
        }
        return {
            status: 200,
            ok: true,
            json: async () => ({ ok: true, marketplace: { agents: [] } })
        };
    };

    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    await modal.requestMarketplace({ action: 'enable_agent', agentRef: 'legacy-agents/searchAgent' });

    assert.equal(proofCalls, 2);
    assert.deepEqual(suppliedProofs, ['v1.proof-1', 'v1.proof-2']);
});

test('Marketplace does not retry a rejected mutation for non-CSRF failures', async (t) => {
    const originalFetch = globalThis.fetch;
    const originalProofFetcher = globalThis.__marketplaceFetchMarketplaceProof;
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProofFetcher === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProofFetcher;
    });

    let proofCalls = 0;
    let mutationCalls = 0;
    globalThis.__marketplaceFetchMarketplaceProof = async () => {
        proofCalls += 1;
        return { origin: 'http://localhost:8082', header: 'x-ploinky-csrf-token', csrfToken: 'v1.proof' };
    };
    globalThis.fetch = async () => {
        mutationCalls += 1;
        return {
            status: 403,
            ok: false,
            json: async () => ({ ok: false, error: 'admin_required', message: 'Administrator access is required.' })
        };
    };

    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    await assert.rejects(
        modal.requestMarketplace({ action: 'enable_agent', agentRef: 'legacy-agents/searchAgent' }),
        /Administrator access is required/
    );

    assert.equal(proofCalls, 1);
    assert.equal(mutationCalls, 1);
});

test('Marketplace enables Configure only while its agent is running', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    const settingsButton = {
        dataset: {agentSettingsKey: 'search-settings', agentOperational: 'false'},
        disabled: false,
        setAttribute(name, value) {
            this[name] = value;
        }
    };
    modal.state = {busy: false, agentSettingsBusyKey: ''};
    modal.repositoriesEl = {querySelectorAll: () => []};
    modal.agentsEl = {
        querySelectorAll(selector) {
            return selector === '[data-agent-settings-key]' ? [settingsButton] : [];
        }
    };
    modal.canManageMarketplace = () => true;

    modal.syncInteractiveState();
    assert.equal(settingsButton.disabled, true);

    settingsButton.dataset.agentOperational = 'true';
    modal.syncInteractiveState();
    assert.equal(settingsButton.disabled, false);
    assert.equal(settingsButton['aria-disabled'], 'false');
});

test('Marketplace catalog transitions preserve normalized presentation and real Configure gating without rebuilding rows', async (t) => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({}, () => {});
    modal.state = {
        busy: false,
        marketplace: {
            permissions: {canManage: true},
            agents: [{ref: 'legacy-agents/webAssist', active: true, status: 'starting', running: false,
                statusDetail: 'Background startup is in progress.'}]
        }
    };
    const attributes = () => ({
        setAttribute(name, value) { this[name] = value; },
        removeAttribute(name) { delete this[name]; }
    });
    const status = {...attributes()};
    const settingsButton = {...attributes(), dataset: {agentSettingsKey: 'webassist-settings'}};
    const toggle = {
        ...attributes(),
        dataset: {agentRef: 'legacy-agents/webAssist', active: 'true'},
        classList: {
            active: true,
            toggle(_name, enabled) {
                this.active = enabled;
            }
        },
        textContent: 'Disable'
    };
    const mode = {
        dataset: {enableModeFor: 'legacy-agents/webAssist'},
        closest: () => ({querySelector: () => toggle}),
        toggleAttribute(_name, disabled) { this.disabled = disabled; }
    };
    const row = {
        dataset: {marketplaceAgentRef: 'legacy-agents/webAssist'},
        querySelector(selector) {
            if (selector === '.marketplace-agent-status') return status;
            if (selector === '[data-agent-settings-key]') return settingsButton;
            if (selector === '[data-agent-ref]') return toggle;
            return null;
        }
    };
    modal.agentsEl = {
        querySelectorAll(selector) {
            return {
                '[data-marketplace-agent-ref]': [row],
                '[data-agent-settings-key]': [settingsButton],
                '[data-agent-ref]': [toggle],
                '[data-enable-mode-for]': [mode]
            }[selector] || [];
        }
    };
    modal.renderAgents = () => assert.fail('runtime status updates must not rebuild agent rows');
    t.after(() => clearTimeout(modal.agentStatusRefreshTimer));
    modal.updateAgentRuntimeUi(modal.state.marketplace.agents[0]);
    modal.syncInteractiveState();
    assert.equal(status.textContent, 'Starting up');
    assert.equal(status.title, 'Background startup is in progress.');
    assert.equal(status['aria-label'], 'webAssist status: Starting up');
    assert.equal(settingsButton.disabled, true);
    assert.equal(settingsButton['aria-disabled'], 'true');
    assert.equal(settingsButton.title, 'Configure is available once webAssist is running.');
    assert.equal(mode.disabled, true);

    const sendState = (active, runtimeState) => modal.applyMarketplaceSnapshot({
        ...modal.state.marketplace,
        agents: [{ref: 'legacy-agents/webAssist', active, ...runtimeState}],
    });
    sendState(true, {status: 'running', running: true});
    assert.equal(modal.state.marketplace.agents[0].status, 'running');
    assert.equal(status.textContent, 'Running');
    assert.equal(status.className, 'marketplace-agent-status running');
    assert.equal(status['aria-label'], 'webAssist status: Running');
    assert.equal(status.title, undefined);
    assert.equal(settingsButton.dataset.agentOperational, 'true');
    assert.equal(settingsButton.disabled, false);
    assert.equal(settingsButton['aria-disabled'], 'false');
    assert.equal(settingsButton.title, undefined);
    assert.equal(toggle.dataset.active, 'true');
    assert.equal(toggle.classList.active, true);
    assert.equal(toggle.textContent, 'Disable');

    sendState(true, {status: 'stopped', running: false});
    assert.equal(status.textContent, 'Stopped');
    assert.equal(settingsButton.dataset.agentOperational, 'false');
    assert.equal(settingsButton.disabled, true);
    assert.equal(settingsButton['aria-disabled'], 'true');
    assert.equal(mode.disabled, true);

    sendState(true, {status: 'starting', running: false});
    assert.equal(status.textContent, 'Starting up');
    sendState(true, {status: 'running', running: true});
    assert.equal(settingsButton.disabled, false);
    modal.state.agentMutationBusyRef = 'legacy-agents/webAssist';
    modal.state.agentMutationVerb = 'Disabling';
    sendState(false, {status: 'inactive', running: true});
    assert.equal(status.textContent, 'Disabled');
    assert.equal(status.className, 'marketplace-agent-status disabled');
    assert.equal(status['aria-label'], 'webAssist status: Disabled');
    assert.equal(settingsButton.disabled, true, 'disabled agent cannot configure even with contradictory running evidence');
    assert.equal(settingsButton.dataset.agentOperational, 'false');
    assert.equal(toggle.textContent, 'Disabling...');
    assert.equal(toggle['aria-disabled'], 'true');
    modal.state.agentMutationBusyRef = '';
    sendState(false, {status: 'inactive', running: false});
    assert.equal(toggle.textContent, 'Enable');
    assert.equal(mode.disabled, false);
    assert.equal(toggle['aria-disabled'], 'false');

    sendState(true, {status: 'untrusted arbitrary-class', running: false});
    assert.equal(status.textContent, 'Unknown');
    assert.equal(status.className, 'marketplace-agent-status unknown');
    assert.equal(settingsButton.disabled, true);
    sendState(true, {status: 'failed', running: false, statusDetail: 'The new startup failed.'});
    assert.equal(status.textContent, 'Failed');
    assert.equal(status.title, 'The new startup failed.');
    assert.equal(settingsButton.disabled, true);
});

test('Marketplace stops polling and reports permanent authorization failure', async (t) => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({}, () => {});
    modal.state.marketplace = {permissions: {canManage: true}, agents: []};
    modal.renderStatus = () => {};
    modal.renderState = () => {};
    modal.fetchMarketplaceHalf = async () => { throw Object.assign(new Error('Administrator access is required.'), {status: 403}); };
    t.after(() => clearTimeout(modal.agentStatusRefreshTimer));
    await modal.refreshAgentStatuses();
    assert.equal(modal.agentStatusRefreshStopped, true);
    assert.equal(modal.agentStatusRefreshController, null);
    assert.equal(modal.agentStatusRefreshTimer, undefined);
    assert.equal(modal.state.statusType, 'error');
    assert.equal(modal.state.status, 'Administrator access is required.');
});

test('Marketplace presents a bounded set of distinct lifecycle states', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);

    assert.deepEqual([
        {active: false, status: 'inactive', running: false},
        {active: true, status: 'starting', running: false},
        {active: true, status: 'running', running: true},
        {active: true, status: 'stopped', running: false},
        {active: true, status: 'failed', running: false},
        {active: true, status: 'paused', running: false},
        {active: true, status: 'arbitrary-class-name', running: false}
    ].map(agent => modal.getAgentLifecycleStatus(agent)), [
        'disabled',
        'starting',
        'running',
        'stopped',
        'failed',
        'paused',
        'unknown'
    ]);

    assert.deepEqual(modal.getAgentStatusPresentation({
        active: true,
        status: 'starting',
        running: false,
        statusDetail: 'Background startup is in progress.'
    }), {
        status: 'starting',
        label: 'Starting up',
        detail: 'Background startup is in progress.'
    });
});

test('Marketplace only allows configuration for a verified running agent', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);

    assert.equal(modal.isAgentOperational({active: true, status: 'running', running: true}), true);
    assert.equal(modal.isAgentOperational({active: true, status: 'running'}), false);
    assert.equal(modal.isAgentOperational({active: true, status: 'running', running: false}), false);
    for (const status of ['starting', 'stopped', 'failed', 'paused', 'unknown']) {
        assert.equal(modal.isAgentOperational({active: true, status, running: false}), false, status);
    }
    assert.equal(modal.isAgentOperational({active: false, status: 'disabled', running: false}), false);
});

test('Marketplace ignores settings clicks for agents that are not operational', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({}, () => {});
    modal.openAgentSettings = () => assert.fail('non-operational settings must not open');
    const button = {
        disabled: true,
        dataset: {agentSettingsKey: 'searchAgent', agentOperational: 'false'}
    };

    await modal.handleAgentClick({
        target: {
            closest: selector => selector === '[data-agent-settings-key]' ? button : null
        }
    });
});

test('Marketplace keeps polling after an agent reaches Running without rebuilding unchanged inventory', async (t) => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = Object.create(MarketplaceModal.prototype);
    modal.unloaded = false;
    modal.state = {
        marketplace: {
            agents: [{active: true, status: 'starting', running: false}]
        },
        busy: false,
        agentMutationBusyRef: ''
    };
    modal.fetchMarketplaceHalf = async () => ({
        agents: [{active: true, status: 'running', running: true}]
    });
    let agentRenders = 0;
    let interactiveSyncs = 0;
    modal.renderAgents = () => { agentRenders += 1; };
    modal.syncInteractiveState = () => { interactiveSyncs += 1; };

    await modal.refreshAgentStatuses();

    assert.equal(modal.state.marketplace.agents[0].status, 'running');
    assert.equal(agentRenders, 0);
    assert.equal(interactiveSyncs, 1);
    assert.ok(modal.agentStatusRefreshTimer);
    t.after(() => clearTimeout(modal.agentStatusRefreshTimer));
});

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
}

test('Marketplace polling is serial and resumes after transient failure while preserving mutation errors', async (t) => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({}, () => {});
    modal.state.marketplace = {agents: [], repositories: []};
    modal.state.status = 'Previous mutation failed';
    modal.state.statusType = 'error';
    const request = deferred();
    let requests = 0;
    modal.fetchMarketplaceHalf = async () => {
        requests += 1;
        await request.promise;
        throw Object.assign(new Error('Unavailable'), {status: 503});
    };
    const first = modal.refreshAgentStatuses();
    await modal.refreshAgentStatuses();
    assert.equal(requests, 1);
    request.resolve();
    await first;
    assert.equal(modal.agentStatusRefreshStopped, undefined);
    assert.equal(modal.state.status, 'Previous mutation failed');
    assert.ok(modal.agentStatusRefreshTimer);
    t.after(() => clearTimeout(modal.agentStatusRefreshTimer));
});

test('Marketplace unload aborts an outstanding read and cannot render or schedule another poll', async () => {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector: () => null}, () => {});
    modal.state.marketplace = {agents: [], repositories: []};
    const request = deferred();
    let signal;
    modal.fetchMarketplaceHalf = async (_resource, options) => { signal = options.signal; return request.promise; };
    modal.applyMarketplaceSnapshot = () => assert.fail('unmounted catalog cannot be applied');
    const refresh = modal.refreshAgentStatuses();
    modal.afterUnload();
    assert.equal(signal.aborted, true);
    request.resolve({agents: [], repositories: []});
    await refresh;
    assert.equal(modal.agentStatusRefreshController, null);
    assert.equal(modal.agentStatusRefreshTimer, undefined);
});

test('Marketplace mutation invalidates an older poll even when its response arrives after the mutation', async (t) => {
    const originalFetch = globalThis.fetch;
    const originalProof = globalThis.__marketplaceFetchMarketplaceProof;
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({}, () => {});
    const oldCatalog = {agents: [{ref: 'repo/agent', active: false}], repositories: []};
    const newCatalog = {agents: [{ref: 'repo/agent', active: true}], repositories: []};
    modal.state.marketplace = oldCatalog;
    const request = deferred();
    let readSignal;
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({header: 'x-ploinky-csrf-token', csrfToken: 'test-proof'});
    globalThis.fetch = async (_url, options) => {
        if (options.method === 'POST') return {ok: true, status: 200, json: async () => ({marketplace: newCatalog})};
        readSignal = options.signal;
        await request.promise;
        return {ok: true, status: 200, json: async () => ({marketplace: oldCatalog})};
    };
    modal.applyMarketplaceSnapshot = value => { modal.state.marketplace = value; };
    t.after(() => {
        clearTimeout(modal.agentStatusRefreshTimer);
        globalThis.fetch = originalFetch;
        if (originalProof === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProof;
    });
    const refresh = modal.refreshAgentStatuses();
    modal.state.marketplace = await modal.requestMarketplace({action: 'enable_agent', agentRef: 'repo/agent'});
    assert.equal(readSignal.aborted, true);
    request.resolve();
    await refresh;
    assert.equal(modal.state.marketplace, newCatalog);
    assert.ok(modal.agentStatusRefreshTimer);
});

test('Marketplace unload stops accepted activation observation without fetching inventory or replaying POST', async t => {
    const originalFetch = globalThis.fetch;
    const originalProof = globalThis.__marketplaceFetchMarketplaceProof;
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector: () => null}, () => {});
    const calls = [];
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({header: 'x-proof', csrfToken: 'test-proof'});
    globalThis.fetch = async (url, options) => {
        calls.push({url, options});
        return Response.json({ok: true, action: 'enable_agent', operation: {
            id: '11111111-1111-4111-8111-111111111111', agentRef: 'repo/agent', mode: '', state: 'pending'
        }}, {status: 202});
    };
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProof === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProof;
    });
    const pending = modal.requestMarketplace({action: 'enable_agent', agentRef: 'repo/agent'});
    await new Promise(resolve => setImmediate(resolve));
    modal.afterUnload();
    await assert.rejects(pending, {name: 'AbortError'});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(modal.agentActivationController, null);
});

// The note under an agent row (or an instance line) that says who last restarted or reinstalled it, and
// when. The Router sends `lastLifecycle` to administrators only, and an older Router sends none.
// The time is shown in the viewer's time zone, so the expected text is derived from local dates.
const THIS_YEAR = new Date().getFullYear();
const at = new Date(THIS_YEAR, 11, 3, 10, 42).toISOString();
const lifecycle = (extra = {}) => ({
    action: 'restart_agent', result: 'succeeded', at,
    actor: {kind: 'agent', via: 'AchillesIDE/roboTeamAgent', label: 'Ada'}, ...extra,
});
const available = {available: true};
const instance = (alias, extra = {}) => ({alias, status: 'running', running: true, restart: available, reinstall: available, ...extra});
const marketplaceAgent = (instances, extra = {}) => ({
    ref: 'repo/a', repo: 'repo', name: 'a', active: true, status: 'running', running: true, instances, ...extra,
});

async function mountedMarketplace(t, agents) {
    const originalDocument = globalThis.document;
    globalThis.document = {createElement: tag => new Element(tag), activeElement: null};
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector() {}}, () => {});
    Object.assign(modal, {
        repositoriesEl: new Element('div'), agentsEl: new Element('div'), statusEl: new Element('div'),
        noticeEl: new Element('p'), agentSearchInput: new Element('input'), repoSearchInput: new Element('input'),
        listViewEl: new Element('section'), detailsViewEl: Object.assign(new Element('section'), {hidden: true}),
        detailsTitleEl: new Element('h2'), detailsBodyEl: new Element('div'),
    });
    modal.listViewEl.append(modal.statusEl, modal.noticeEl, modal.agentSearchInput, modal.agentsEl);
    modal.scheduleAgentStatusRefresh = () => {};
    modal.state.marketplace = {
        repositories: [{name: 'repo', kind: 'agents', installed: true}], agents,
        permissions: {canManage: true, canRestart: true, canReinstall: true, production: false},
    };
    t.after(() => {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    });
    modal.renderState();
    return modal;
}

const showAgents = (modal, agents) => modal.applyMarketplaceSnapshot({...modal.state.marketplace, agents});
const lastActionsOf = root => elements(root).filter(item => item.className === 'marketplace-agent-last-action');
const agentRowOf = modal => elements(modal.agentsEl).find(item => item.dataset.marketplaceAgentRef === 'repo/a');

test('Marketplace words the last Restart or Reinstall with its actor and time', () => {
    const sentence = (extra) => lifecycleSentence(lifecycle(extra));
    assert.equal(sentence(), 'Restarted by robot Ada, 3 Dec 10:42');
    assert.equal(sentence({action: 'reinstall_agent'}), 'Reinstalled by robot Ada, 3 Dec 10:42');
    assert.equal(sentence({action: 'reinstall_agent', result: 'failed', actor: {kind: 'admin', user: 'admin@example.com'}}),
        'Reinstall by admin@example.com failed, 3 Dec 10:42');
    assert.equal(sentence({result: 'failed', code: 'agent_source_changed'}), 'Restart by robot Ada failed, 3 Dec 10:42');
    // Without a name the actor is still told apart by kind; an old year is not left implicit.
    assert.equal(sentence({actor: {kind: 'agent'}}), 'Restarted by an agent, 3 Dec 10:42');
    assert.equal(sentence({actor: {kind: 'agent', via: 'AchillesIDE/roboTeamAgent'}}), 'Restarted by agent AchillesIDE/roboTeamAgent, 3 Dec 10:42');
    assert.equal(sentence({actor: {kind: 'admin'}}), 'Restarted by an administrator, 3 Dec 10:42');
    assert.equal(lifecycleSentence(lifecycle({at: new Date(THIS_YEAR - 1, 0, 9, 7, 5).toISOString()})),
        `Restarted by robot Ada, 9 Jan ${THIS_YEAR - 1} 07:05`);
    assert.equal(lifecycleSentence(lifecycle({at: 'not a time'})), 'Restarted by robot Ada');
});

test('Marketplace shows no last-action sentence for a record it cannot read', () => {
    assert.equal(lifecycleSentence(undefined), '');
    assert.equal(lifecycleSentence(null), '');
    assert.equal(lifecycleSentence('restart_agent'), '');
    assert.equal(lifecycleSentence(lifecycle({action: 'enable_agent'})), '');
    assert.equal(lifecycleSentence(lifecycle({action: 'constructor'})), '');
    assert.equal(lifecycleSentence(lifecycle({result: 'pending'})), '');
    assert.equal(lifecycleSentence(lifecycle({actor: {kind: 'system', label: 'x'}})), '');
    assert.equal(lifecycleSentence(lifecycle({actor: null})), '');
    assert.equal(agentLastAction(marketplaceAgent([instance('')])), '');
    assert.equal(agentLastAction({active: false, instances: [instance('', {lastLifecycle: lifecycle()})]}), '');
    assert.equal(agentLastAction({active: true, lastLifecycle: lifecycle()}), '', 'only an instance carries the record');
});

test('Marketplace cuts a 200-character label to 64 characters and keeps it plain text', () => {
    const long = 'x'.repeat(200);
    const robot = lifecycleSentence(lifecycle({actor: {kind: 'agent', label: long}}));
    assert.equal(robot, `Restarted by robot ${'x'.repeat(LIFECYCLE_LABEL_MAX)}, 3 Dec 10:42`);
    assert.equal(LIFECYCLE_LABEL_MAX, 64);
    assert.doesNotMatch(robot, /x{65}/);
    const admin = lifecycleSentence(lifecycle({actor: {kind: 'admin', user: `${long}@example.com`}}));
    assert.doesNotMatch(admin, /x{65}/);
    assert.equal(admin, `Restarted by ${'x'.repeat(64)}, 3 Dec 10:42`);
    // The cut counts characters, not UTF-16 units, so a pair is not split.
    const emoji = lifecycleSentence(lifecycle({actor: {kind: 'agent', label: '\u{1F916}'.repeat(100)}}));
    assert.equal(Array.from(emoji.split(', ')[0].replace('Restarted by robot ', '')).length, 64);
    // Markup stays literal characters; line breaks and bidirectional controls do not reach the sentence.
    const markup = '<img src=x onerror=alert(1)>';
    assert.equal(lifecycleSentence(lifecycle({actor: {kind: 'agent', label: markup}})), `Restarted by robot ${markup}, 3 Dec 10:42`);
    assert.equal(lifecycleSentence(lifecycle({actor: {kind: 'agent', label: 'Ada\n\u202Eevil\tbot'}})),
        'Restarted by robot Ada evil bot, 3 Dec 10:42');
});

test('Marketplace shows the last action of a single-instance agent on its row and removes it with the record', async (t) => {
    const modal = await mountedMarketplace(t, [marketplaceAgent([instance('', {lastLifecycle: lifecycle()})])]);
    const row = agentRowOf(modal);
    const [note, ...others] = lastActionsOf(row);
    assert.equal(others.length, 0);
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, 'Restarted by robot Ada, 3 Dec 10:42');
    assert.equal(note.role, undefined, 'a poll that repeats the sentence must not announce it again');
    assert.equal(note.parentNode, row, 'a full-width child of the row, outside the state and controls columns');
    assert.deepEqual(row.children.slice(0, 3).map(child => child.className.split(' ')[0]),
        ['marketplace-identity', 'marketplace-agent-status', 'marketplace-agent-controls']);

    showAgents(modal, [marketplaceAgent([instance('', {lastLifecycle: lifecycle({
        action: 'reinstall_agent', result: 'failed', actor: {kind: 'admin', user: 'admin@example.com'},
    })})])]);
    assert.equal(agentRowOf(modal), row, 'the row is updated in place');
    assert.equal(lastActionsOf(row)[0], note);
    assert.equal(note.textContent, 'Reinstall by admin@example.com failed, 3 Dec 10:42');

    showAgents(modal, [marketplaceAgent([instance('')])]);
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, '');
});

test('Marketplace renders a label as text, never as markup', async (t) => {
    const label = '<b onclick="steal()">Ada</b>';
    const modal = await mountedMarketplace(t, [marketplaceAgent([instance('', {
        lastLifecycle: lifecycle({actor: {kind: 'agent', label}}),
    })])]);
    const [note] = lastActionsOf(agentRowOf(modal));
    assert.equal(note.textContent, `Restarted by robot ${label}, 3 Dec 10:42`);
    assert.equal(note.children.length, 0, 'the sentence is one text node, not parsed markup');

    // From here any markup assignment on the note is a failure; a 200-character markup label is cut at the element too.
    Object.defineProperty(note, 'innerHTML', {set() { throw new Error('the note must not be set as markup'); }});
    const long = `<i>${'y'.repeat(200)}</i>`;
    showAgents(modal, [marketplaceAgent([instance('', {lastLifecycle: lifecycle({actor: {kind: 'agent', label: long}})})])]);
    assert.equal(note.textContent, `Restarted by robot <i>${'y'.repeat(61)}, 3 Dec 10:42`);
});

test('Marketplace shows the last action of each instance of a multi-instance agent on its own line', async (t) => {
    const modal = await mountedMarketplace(t, [marketplaceAgent([
        instance('', {lastLifecycle: lifecycle()}),
        instance('blue', {lastLifecycle: lifecycle({action: 'reinstall_agent', result: 'failed', actor: {kind: 'admin', user: 'admin@example.com'}})}),
        instance('green'),
    ])]);
    const row = agentRowOf(modal);
    const lines = elements(row).filter(item => item.className === 'marketplace-agent-instance');
    assert.equal(lines.length, 3);
    const notes = lines.map(line => lastActionsOf(line));
    assert.deepEqual(notes.map(list => list.length), [1, 1, 1]);
    assert.deepEqual(notes.map(([note]) => note.textContent), [
        'Restarted by robot Ada, 3 Dec 10:42', 'Reinstall by admin@example.com failed, 3 Dec 10:42', '',
    ]);
    assert.deepEqual(notes.map(([note]) => note.hidden), [false, false, true]);
    const rowNote = row.children.find(child => child.className === 'marketplace-agent-last-action');
    assert.equal(rowNote.hidden, true, 'with several instances the row itself carries no sentence');
    assert.equal(rowNote.textContent, '');

    showAgents(modal, [marketplaceAgent([
        instance('', {lastLifecycle: lifecycle()}), instance('blue'), instance('green'),
    ])]);
    assert.deepEqual(lines.map(line => lastActionsOf(line)[0].hidden), [false, true, true]);
    assert.equal(lastActionsOf(lines[1])[0].textContent, '');

    // Back to one instance: the row carries the sentence again and the lines are gone.
    showAgents(modal, [marketplaceAgent([instance('blue', {lastLifecycle: lifecycle({actor: {kind: 'agent', label: 'Bo'}})})])]);
    assert.equal(rowNote.hidden, false);
    assert.equal(rowNote.textContent, 'Restarted by robot Bo, 3 Dec 10:42');
});

test('Marketplace keeps the focus on a control while the last-action note changes', async (t) => {
    const modal = await mountedMarketplace(t, [marketplaceAgent([instance('')])]);
    const row = agentRowOf(modal);
    const restart = elements(row).find(item => item.dataset.agentAction === 'restart_agent');
    restart.focus();
    assert.equal(globalThis.document.activeElement, restart);
    showAgents(modal, [marketplaceAgent([instance('', {lastLifecycle: lifecycle()})])]);
    assert.equal(globalThis.document.activeElement, restart);
    assert.equal(lastActionsOf(row)[0].textContent, 'Restarted by robot Ada, 3 Dec 10:42');
    showAgents(modal, [marketplaceAgent([instance('')])]);
    assert.equal(globalThis.document.activeElement, restart);
});

test('Marketplace stylesheet places the last-action note across the row without moving its columns', async () => {
    const {readFile} = await import('node:fs/promises');
    const css = await readFile(new URL('../../IDE-plugins/marketplace/components/marketplace-modal/marketplace-modal.css', import.meta.url), 'utf8');
    assert.match(css, /\.marketplace-agent-note,\s*marketplace-modal \.marketplace-agent-last-action\s*\{\s*grid-column: 1 \/ -1;/);
    assert.match(css, /marketplace-modal \.marketplace-agent-row\s*\{\s*grid-template-columns: minmax\(0, 1fr\) 92px auto;/);
    assert.doesNotMatch(css, /\.marketplace-agent-last-action\s*\{[^}]*display:/);
    assert.doesNotMatch(css, /\.marketplace-agent-last-action\s*\{[^}]*#[0-9a-f]{3,6}/i);
});
