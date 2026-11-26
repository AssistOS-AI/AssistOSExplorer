import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {getVisibleMarketplaceCatalog} from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceVisibility.js';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {fetchMarketplaceProof} from '../../services/infrastructure/authApi.js';
import {marketplaceCatalog, hiddenRepositoryNames, visibleRepositoryNames, visibleAgentRefs} from '../helpers/marketplaceCatalog.js';

class Element {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.dataset = {};
        this.textContent = '';
        this.className = '';
        this.classList = {toggle() {}};
    }
    append(...children) {
        for (const child of children) child.parent = this;
        this.children.push(...children);
    }
    replaceChildren(...children) {
        this.children = [];
        this.append(...children);
    }
    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(child => child !== this);
        this.parent = null;
    }
    set innerHTML(value) { this.children = []; this.textContent = value; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    toggleAttribute(name, value) { this[name] = value; }
    removeEventListener() {}
    querySelectorAll(selector) {
        return this.children.flatMap(elements).filter(element => {
            if (selector.startsWith('.')) return element.className.split(' ').includes(selector.slice(1));
            const attribute = selector.match(/^\[data-([a-z-]+)\]$/);
            if (!attribute) return false;
            const key = attribute[1].replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
            return key in element.dataset;
        });
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function elements(root) {
    return [root, ...root.children.flatMap(elements)];
}

function renderedRefs(modal) {
    return elements(modal.agentsEl).map(row => row.dataset.marketplaceAgentRef).filter(Boolean);
}

function renderedRepos(modal, tab) {
    const className = tab === 'agents' ? 'marketplace-repo-title' : 'marketplace-title';
    return elements(tab === 'agents' ? modal.agentsEl : modal.repositoriesEl)
        .filter(row => row.className.split(' ').includes(className)).map(row => row.textContent);
}

async function createModal(t) {
    const originalDocument = globalThis.document;
    globalThis.document = {createElement: tag => new Element(tag)};
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector() {}}, () => {});
    modal.repositoriesEl = new Element('div');
    modal.agentsEl = new Element('div');
    modal.state.marketplace = marketplaceCatalog();
    modal.state.expandedAgentRepos = Object.fromEntries([
        ...modal.state.marketplace.repositories.map(repo => repo.name), 'AllowedOrphan', '__no_repo__',
    ].map(name => [name, true]));
    modal.state.agentSettingsItems = [{
        key: 'worker-settings', available: true, ownerAgent: 'AchillesIDE/worker', settingsComponent: 'worker-settings',
    }];
    t.after(() => {
        clearTimeout(modal.agentStatusRefreshTimer);
        clearTimeout(modal.agentSearchTimer);
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    });
    return modal;
}

test('Marketplace visibility excludes every named repository, skill source, alias and associated agent without changing source state', () => {
    const source = marketplaceCatalog();
    const before = structuredClone(source);
    const visible = getVisibleMarketplaceCatalog(source);
    assert.deepEqual(visible.repositories.map(repo => repo.name), visibleRepositoryNames);
    assert.deepEqual(visible.agents.map(agent => agent.ref), visibleAgentRefs);
    assert.deepEqual(source, before);
    assert.equal(visible.agents[0], source.agents.find(agent => agent.ref === visibleAgentRefs[0]), 'preserve lifecycle identity');
    assert.equal(visible.repositories[0].activeAgentsCount, 1, 'counts exclude skill entries from the runtime registry');
    delete source.enabledAgents;
    assert.equal(getVisibleMarketplaceCatalog(source).repositories[0].activeAgentsCount, 1, 'active rows supply counts without registry data');
    assert.deepEqual(getVisibleMarketplaceCatalog({}), {repositories: [], agents: []});
});

test('Marketplace propagates skill source aliases regardless of order and filters orphaned hidden refs', () => {
    const source = marketplaceCatalog();
    source.repositories.reverse();
    assert.deepEqual(getVisibleMarketplaceCatalog(source).repositories.map(repo => repo.name), [...visibleRepositoryNames].reverse());
    source.repositories = [];
    assert.ok(!getVisibleMarketplaceCatalog(source).agents.some(agent => agent.ref === 'BASIC/orphan'));
    assert.ok(getVisibleMarketplaceCatalog(source).agents.some(agent => agent.ref === 'AllowedOrphan/worker'));
});

test('Marketplace resolves encoded Git source names and preserves unrelated names and malformed escapes', () => {
    const sources = [
        'https://github.com/AssistOS-AI/%42asic.git',
        'git+https://github.com/AssistOS-AI/%44ocumentationSkills.git#main',
        'ssh://git@github.com/PloinkyRepos/Container-Image-Builds.git/',
        'git@github.com:PloinkyRepos/CLOUD.git',
    ];
    const repositories = sources.map((url, index) => ({name: `encoded-alias-${index}`, url, kind: 'agents'}));
    repositories.push({name: 'basic-tools', kind: 'agents'}, {name: 'broken%escape', kind: 'unknown'});
    const agents = repositories.map(repo => ({repo: repo.name, name: 'worker', ref: `${repo.name}/worker`}));
    const visible = getVisibleMarketplaceCatalog({repositories, agents});
    assert.deepEqual(visible.repositories.map(repo => repo.name), ['basic-tools', 'broken%escape']);
    assert.deepEqual(visible.agents.map(agent => agent.ref), ['basic-tools/worker', 'broken%escape/worker']);
});

test('Marketplace enabled counts distinguish case-sensitive agent names from hidden skill entries', () => {
    const visible = getVisibleMarketplaceCatalog({
        repositories: [{name: 'allowed', kind: 'agents'}],
        agents: [
            {repo: 'allowed', name: 'Agent', ref: 'allowed/Agent', type: 'skill', active: true},
            {repo: 'allowed', name: 'agent', ref: 'allowed/agent', active: true},
        ],
        enabledAgents: [{repoName: 'allowed', agentName: 'Agent'}, {repoName: 'allowed', agentName: 'agent'}],
    });
    assert.deepEqual(visible.agents.map(agent => agent.name), ['agent']);
    assert.equal(visible.repositories[0].activeAgentsCount, 1);
});

test('Marketplace keeps distinct local repository groups, counts and lifecycle refs despite similar visibility identities', async (t) => {
    const modal = await createModal(t);
    const repositories = ['tools', 'tools.git', 'Tools'].map(name => ({name, kind: 'agents', installed: true}));
    const agents = repositories.map((repo, index) => ({
        repo: repo.name, name: 'worker', ref: `${repo.name}/worker`,
        active: index !== 1, status: index === 1 ? 'inactive' : 'running', running: index !== 1,
    }));
    const catalog = {repositories, agents, permissions: {canManage: true}};
    const counts = value => getVisibleMarketplaceCatalog(value).repositories.map(repo => [repo.name, repo.activeAgentsCount]);
    assert.deepEqual(counts(catalog), [['tools', 1], ['tools.git', 0], ['Tools', 1]]);
    catalog.enabledAgents = [{repoName: 'tools', agentName: 'worker'}, {repoName: 'Tools', agentName: 'worker'}];
    assert.deepEqual(counts(catalog), [['tools', 1], ['tools.git', 0], ['Tools', 1]]);
    assert.deepEqual(counts({
        ...catalog, enabledAgents: repositories.map(repo => ({repoName: repo.name, agentName: 'worker'})),
    }), [['tools', 1], ['tools.git', 1], ['Tools', 1]], 'one enabled record per distinct local repository');

    modal.state.marketplace = catalog;
    modal.state.expandedAgentRepos = Object.fromEntries(repositories.map(repo => [repo.name, true]));
    modal.renderState();
    const groups = modal.agentsEl.children.map(group => ({
        name: elements(group).find(row => row.className.includes('marketplace-repo-title')).textContent,
        refs: elements(group).map(row => row.dataset.marketplaceAgentRef).filter(Boolean),
    }));
    assert.deepEqual(groups, repositories.map(repo => ({name: repo.name, refs: [`${repo.name}/worker`]})));
    assert.deepEqual(modal.repositoriesEl.children.map(row => (
        elements(row).filter(child => child.className === 'marketplace-meta' && !child.hidden).length
    )), [1, 0, 1], 'each repository warning counts only its own enabled agents');

    const updatedRefs = [];
    modal.updateAgentRuntimeUi = agent => updatedRefs.push(agent.ref);
    const refreshed = structuredClone(catalog);
    Object.assign(refreshed.agents[1], {active: true, status: 'starting', running: false});
    modal.applyMarketplaceSnapshot(refreshed);
    assert.deepEqual(updatedRefs, ['tools/worker', 'tools.git/worker', 'Tools/worker']);
    assert.deepEqual(modal.state.marketplace.agents.map(agent => agent.status), ['running', 'starting', 'running']);
});

test('Marketplace renders only visible repositories and agents in both tabs and type filters', async (t) => {
    const modal = await createModal(t);
    modal.renderState();
    assert.deepEqual(renderedRefs(modal), visibleAgentRefs);
    assert.deepEqual(renderedRepos(modal, 'agents'), [...visibleRepositoryNames, 'AllowedOrphan', '(No repository)']);
    assert.deepEqual(renderedRepos(modal, 'repos'), visibleRepositoryNames.filter(name => name !== 'resources'));
    modal.switchRepoKindTab({currentTarget: {dataset: {repoKindTab: 'others'}}});
    assert.deepEqual(renderedRepos(modal, 'repos'), ['resources']);
    modal.switchRepoKindTab({currentTarget: {dataset: {repoKindTab: 'skills'}}});
    assert.equal(modal.state.activeRepoKindTab, 'agents', 'a stale skills selection returns to Agent Repos');
    assert.deepEqual(renderedRepos(modal, 'repos'), visibleRepositoryNames.filter(name => name !== 'resources'));
    const html = await fs.readFile(new URL('../../IDE-plugins/marketplace/components/marketplace-modal/marketplace-modal.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /Skills Repos|data-repo-kind-tab="skills"/);
    assert.match(elements(modal.repositoriesEl).map(row => row.textContent).join(' '), /1 enabled agent will be removed/);
    assert.doesNotMatch(elements(modal.repositoriesEl).map(row => row.textContent).join(' '), /99 enabled/);
});

test('Marketplace search cannot restore hidden groups or entries, while allowed matches remain searchable', async (t) => {
    const modal = await createModal(t);
    for (const query of [...hiddenRepositoryNames, 'alias-', 'custom-skills', 'mixed-source', 'hidden-skill', 'worker']) {
        modal.state.agentSearchQuery = query;
        modal.renderAgents();
        assert.ok(renderedRefs(modal).every(ref => visibleAgentRefs.includes(ref)), query);
        assert.ok(renderedRepos(modal, 'agents').every(name => [...visibleRepositoryNames, 'AllowedOrphan'].includes(name)), query);
    }
    t.mock.timers.enable({apis: ['setTimeout']});
    modal.handleAgentSearchInput({target: {value: 'allowedORPHAN'}});
    t.mock.timers.tick(500);
    assert.deepEqual(renderedRefs(modal), ['AllowedOrphan/worker']);
    modal.state.agentSearchQuery = 'hidden-skill';
    modal.renderAgents();
    assert.match(modal.agentsEl.textContent, /No agents or repositories match/);
});

test('Marketplace load, agent polling and repository refresh apply the same visibility policy', async (t) => {
    const modal = await createModal(t);
    const catalog = marketplaceCatalog();
    catalog.permissions.canManage = false;
    modal.state.marketplace = null;
    modal.requestMarketplace = async () => structuredClone(catalog);
    modal.fetchMarketplaceHalf = async resource => (resource === 'agents'
        ? { agents: structuredClone(catalog.agents), enabledAgents: structuredClone(catalog.enabledAgents) }
        : { repositories: structuredClone(catalog.repositories) });
    await modal.loadMarketplace();
    assert.deepEqual(renderedRefs(modal), visibleAgentRefs);
    await modal.refreshAgentStatuses();
    assert.deepEqual(renderedRefs(modal), visibleAgentRefs, 'agent polling keeps the same policy');
    catalog.repositories.find(repo => repo.name === 'proxies').kind = 'mixed';
    modal.mergeMarketplaceSnapshot({ repositories: structuredClone(catalog.repositories) });
    assert.ok(!renderedRefs(modal).includes('proxies/worker'));
    assert.ok(!renderedRepos(modal, 'repos').includes('proxies'), 'repository refresh updates the Repos tab');
    assert.ok(renderedRefs(modal).includes('AchillesCLI/worker'));
});

test('ScriptaHub is the one mixed source that stays listed, also under an alias', async (t) => {
    const url = 'git@github.com:Axiologic/ScriptaHubAgent.git';
    const repositories = [
        {name: 'ScriptaHubAgent', url, kind: 'mixed'},
        {name: 'books', url, kind: 'mixed'},
        {name: 'bizanso', url: 'https://github.com/Axiologic/bizanso.git', kind: 'mixed'},
    ];
    const agents = ['ScriptaHubAgent', 'books', 'bizanso'].map(repo => ({
        ref: `${repo}/worker`, repo, name: 'worker', active: true,
    }));
    const catalog = getVisibleMarketplaceCatalog({repositories, agents});
    assert.deepEqual(catalog.repositories.map(repo => [repo.name, repo.kind, repo.activeAgentsCount]), [
        ['ScriptaHubAgent', 'agents', 1],
        ['books', 'agents', 1],
    ]);
    assert.deepEqual(catalog.agents.map(agent => agent.ref), ['ScriptaHubAgent/worker', 'books/worker']);
    assert.equal(repositories[0].kind, 'mixed', 'the router catalog is not modified');

    const modal = await createModal(t);
    modal.fetchMarketplaceHalf = async resource => (resource === 'agents'
        ? {agents: structuredClone(agents), enabledAgents: []}
        : {repositories: structuredClone(repositories)});
    await modal.loadMarketplace();
    assert.ok(renderedRefs(modal).includes('ScriptaHubAgent/worker'));
    assert.ok(!renderedRefs(modal).includes('bizanso/worker'));
    assert.ok(renderedRepos(modal, 'repos').includes('ScriptaHubAgent'));
    assert.ok(!renderedRepos(modal, 'repos').includes('bizanso'));
});

test('Marketplace catalog updates retain visible rows and never add hidden startups', async (t) => {
    const modal = await createModal(t);
    modal.renderState();
    const visibleRows = [...modal.agentsEl.children];
    const updatedRefs = [];
    modal.updateAgentRuntimeUi = agent => updatedRefs.push(agent.ref);
    const refreshed = structuredClone(modal.state.marketplace);
    for (const agent of refreshed.agents) Object.assign(agent, {active: true, status: 'starting', running: false});
    modal.applyMarketplaceSnapshot(refreshed);
    assert.ok(updatedRefs.includes('AchillesIDE/worker'));
    assert.ok(updatedRefs.every(ref => visibleAgentRefs.includes(ref)));
    assert.deepEqual(modal.agentsEl.children, visibleRows, 'catalog transitions preserve row controls');
    assert.ok(modal.agentStatusRefreshTimer);
    assert.deepEqual(renderedRefs(modal), visibleAgentRefs);
});

test('Marketplace snapshots preserve actual rows, runtime-mode choices, expansion and pending labels while refreshing counts', async (t) => {
    const modal = await createModal(t);
    modal.renderState();
    const agentRow = modal.agentsEl.querySelectorAll('[data-marketplace-agent-ref]')
        .find(row => row.dataset.marketplaceAgentRef === 'AchillesIDE/worker');
    const repoRow = modal.repositoriesEl.querySelectorAll('[data-marketplace-repo-name]')
        .find(row => row.dataset.marketplaceRepoName === 'AchillesIDE');
    const mode = agentRow.querySelector('[data-enable-mode-for]');
    const toggle = agentRow.querySelector('[data-agent-ref]');
    const status = agentRow.querySelector('.marketplace-agent-status');
    const note = repoRow.querySelector('.marketplace-meta');
    mode.value = 'global';
    const inactiveRow = modal.agentsEl.querySelectorAll('[data-marketplace-agent-ref]')
        .find(row => row.dataset.marketplaceAgentRef === 'AllowedOrphan/worker');
    const inactiveMode = inactiveRow.querySelector('[data-enable-mode-for]');
    inactiveMode.value = 'devel';
    const expanded = modal.state.expandedAgentRepos;
    modal.state.agentMutationBusyRef = 'AchillesIDE/worker';
    modal.state.agentMutationVerb = 'Disabling';
    const refreshed = structuredClone(modal.state.marketplace);
    const agent = refreshed.agents.find(item => item.ref === 'AchillesIDE/worker');
    Object.assign(agent, {active: false, status: 'inactive', running: false, statusDetail: 'Disabled by administrator.',
        pid: null, containerName: '', runtime: ''});
    refreshed.enabledAgents = refreshed.enabledAgents.filter(item => item.repoName !== 'AchillesIDE');
    modal.applyMarketplaceSnapshot(refreshed);
    assert.equal(modal.agentsEl.querySelectorAll('[data-marketplace-agent-ref]').find(row => row.dataset.marketplaceAgentRef === agent.ref), agentRow);
    assert.equal(modal.repositoriesEl.querySelectorAll('[data-marketplace-repo-name]').find(row => row.dataset.marketplaceRepoName === 'AchillesIDE'), repoRow);
    assert.equal(agentRow.querySelector('[data-enable-mode-for]'), mode);
    assert.equal(mode.value, 'global');
    assert.equal(modal.state.expandedAgentRepos, expanded);
    assert.equal(status.textContent, 'Disabled');
    assert.equal(status.title, 'Disabled by administrator.');
    assert.equal(toggle.textContent, 'Disabling...');
    assert.equal(toggle.disabled, true);
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, '');
    assert.equal(modal.state.marketplace.enabledAgents, refreshed.enabledAgents);

    const enabled = structuredClone(refreshed);
    Object.assign(enabled.agents.find(item => item.ref === agent.ref), {active: true, status: 'starting', running: false,
        statusDetail: 'New startup.', pid: 4712, containerName: 'workspace-AchillesIDE-worker-generation', runtime: 'container', enableMode: 'isolated'});
    enabled.enabledAgents.push({repoName: 'AchillesIDE', agentName: 'worker'});
    modal.applyMarketplaceSnapshot(enabled);
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, '1 enabled agent will be removed if this repo is uninstalled.');
    assert.equal(status.title, 'New startup.');
    assert.equal(status.textContent, 'Starting up');
    assert.equal(mode.value, 'isolated', 'an enabled agent shows its authoritative runtime mode');
    assert.equal(inactiveRow.querySelector('[data-enable-mode-for]'), inactiveMode);
    assert.equal(inactiveMode.value, 'devel', 'another inactive agent retains its selected mode through runtime replacement');
    assert.equal(modal.state.expandedAgentRepos, expanded);
});

test('Marketplace offers only manifest enable modes and enables with the manifest default', async (t) => {
    const modal = await createModal(t);
    const agent = modal.state.marketplace.agents.find(item => item.ref === 'AllowedOrphan/worker');
    Object.assign(agent, {enableModes: ['global', 'devel'], enableMode: 'global'});
    modal.renderState();
    const row = modal.agentsEl.querySelectorAll('[data-marketplace-agent-ref]')
        .find(item => item.dataset.marketplaceAgentRef === agent.ref);
    const mode = row.querySelector('[data-enable-mode-for]');
    const toggle = row.querySelector('[data-agent-ref]');
    assert.deepEqual(mode.children.map(option => option.value), ['global', 'devel']);
    assert.deepEqual(mode.children.filter(option => option.selected).map(option => option.value), ['global']);
    assert.equal(toggle.dataset.enableMode, 'global');

    const requests = [];
    modal.requestMarketplace = async (body) => { requests.push(body); return modal.state.marketplace; };
    modal.scheduleAgentStatusRefresh = () => {};
    await modal.handleAgentClick({target: {closest: selector => (selector === '[data-agent-ref]' ? toggle : null)}});
    assert.deepEqual(requests, [{action: 'enable_agent', agentRef: agent.ref, mode: 'global'}]);
});

test('Marketplace defaults an unlisted current mode to the first manifest enable mode', async (t) => {
    const modal = await createModal(t);
    const agent = modal.state.marketplace.agents.find(item => item.ref === 'AllowedOrphan/worker');
    Object.assign(agent, {enableModes: ['global'], enableMode: 'isolated'});
    modal.renderState();
    const toggle = modal.agentsEl.querySelectorAll('[data-agent-ref]')
        .find(item => item.dataset.agentRef === agent.ref);
    assert.equal(toggle.dataset.enableMode, 'global');
});

for (const status of [401, 403]) {
    test(`Marketplace removes cached management controls after refresh authorization failure ${status}`, async (t) => {
        const modal = await createModal(t);
        modal.renderState();
        assert.ok(modal.agentsEl.querySelectorAll('[data-agent-ref]').length > 0);
        assert.ok(modal.agentsEl.querySelectorAll('[data-agent-settings-key]').length > 0);
        assert.ok(modal.repositoriesEl.querySelectorAll('[data-repo-name]').length > 0);
        if (status === 403) {
            modal.state.status = 'The previous agent mutation failed.';
            modal.state.statusType = 'error';
        }
        modal.fetchMarketplaceHalf = async () => {
            throw Object.assign(new Error('Authentication is required.'), {status});
        };
        await modal.refreshAgentStatuses();
        assert.equal(modal.agentStatusRefreshStopped, true);
        assert.equal(modal.canManageMarketplace(), false);
        assert.deepEqual(modal.agentsEl.querySelectorAll('[data-agent-ref]'), []);
        assert.deepEqual(modal.agentsEl.querySelectorAll('[data-agent-settings-key]'), []);
        assert.deepEqual(modal.repositoriesEl.querySelectorAll('[data-repo-name]'), []);
        assert.ok(modal.agentsEl.querySelectorAll('[data-enable-mode-for]').every(select => select.disabled));
        assert.equal(modal.state.statusType, 'error');
        assert.equal(modal.state.status, status === 401
            ? 'Authentication is required.' : 'The previous agent mutation failed.');
        assert.deepEqual(renderedRefs(modal), visibleAgentRefs, 'read-only cached inventory remains visible');
    });
}

const updateResource = '/api/marketplace/agent-updates';
const updateEntry = {repo: 'AchillesIDE', agent: 'worker', updatable: true, drift: null};
const enabledListing = () => Response.json({ok: true, enabled: true, agents: [updateEntry]});

function updateResponse(exit, outcome, {plan = null, ...details} = {}, status = 200, headers) {
    return Response.json({
        ok: exit === 0 || outcome === 'running', exit, outcome, plan, restartScope: plan?.kind ?? null,
        metadata: null, codeActivated: false, warnings: [], ...details,
    }, {status, headers});
}

async function createUpdateModal(t, {listing, preview, result, operation, canManage = false}) {
    const modal = await createModal(t);
    const catalog = modal.state.marketplace;
    catalog.permissions.canManage = canManage;
    const originalFetch = globalThis.fetch;
    const originalProof = globalThis.__marketplaceFetchMarketplaceProof;
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProof === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProof;
    });

    const calls = [];
    let proofCount = 0;
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({
        header: 'x-ploinky-browser-csrf-token', csrfToken: `proof-${++proofCount}`,
    });
    globalThis.fetch = async (url, options) => {
        const body = options.body ? JSON.parse(options.body) : undefined;
        calls.push({url, method: options.method || 'GET', credentials: options.credentials, headers: {...options.headers}, body});
        if (url === '/api/marketplace/repos') return Response.json({repositories: catalog.repositories});
        if (url === '/api/marketplace/agents') return Response.json({agents: catalog.agents, permissions: catalog.permissions});
        if (url.startsWith(`${updateResource}?operation=`)) return operation(url, options, modal);
        assert.equal(url, updateResource);
        if (!body) return listing?.() || enabledListing();
        return (body.preview ? preview : result)?.();
    };
    await modal.loadMarketplace();
    return {modal, calls};
}

function updateButton(modal, action) {
    return elements(modal.agentsEl).find(element => element.tagName === 'button' && element.textContent === action);
}

async function clickUpdateButton(modal, action) {
    const button = updateButton(modal, action);
    assert.ok(button, `${action} button`);
    await modal.handleAgentClick({
        target: {closest: selector => modal.agentsEl.querySelectorAll(selector).includes(button) ? button : null},
    });
}

function updateRowText(modal) {
    const row = elements(modal.agentsEl).find(element => element.dataset.marketplaceAgentRef === 'AchillesIDE/worker');
    return elements(row).map(element => element.textContent).join('\n');
}

const wholePlan = {kind: 'whole', instances: ['AchillesIDE/worker']};
const targetedPlan = {...wholePlan, kind: 'targeted'};
const fullPreview = () => updateResponse(0, 'preview', {
    plan: {...wholePlan, changedPaths: [{path: 'worker/main.js', status: 'M'}, {path: 'worker/<img>.js', status: 'A'}]},
});
const operationId = '0123456789abcdef0123456789abcdef';

function runningUpdate(retryAfter) {
    return updateResponse(null, 'running', {plan: wholePlan, operationId}, 202,
        retryAfter ? {'Retry-After': retryAfter} : undefined);
}

async function beginObservedUpdate(t, options) {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 26)});
    const fixture = await createUpdateModal(t, {preview: fullPreview, result: () => runningUpdate(), ...options});
    t.after(() => fixture.modal.afterUnload());
    await clickUpdateButton(fixture.modal, 'Update');
    const apply = clickUpdateButton(fixture.modal, 'Apply');
    await new Promise(resolve => setImmediate(resolve));
    return {...fixture, apply};
}

async function tickObserver(t, milliseconds) {
    t.mock.timers.tick(milliseconds);
    await new Promise(resolve => setImmediate(resolve));
}

test('Marketplace offers non-admins Update for updatable rows and previews before applying with CSRF', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        preview: fullPreview,
        result: () => updateResponse(0, 'succeeded', {plan: targetedPlan, codeActivated: true, metadata: 'unsynced'}),
    });
    assert.equal(modal.canManageMarketplace(), false);
    assert.equal(elements(modal.agentsEl).filter(element => element.textContent === 'Update').length, 1);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Changed files.*M worker\/main\.js.*A worker\/<img>\.js/s);
    assert.match(updateRowText(modal), /Restart scope.*Whole workspace/i);
    assert.match(updateRowText(modal), /Whole-workspace restart required/i);
    assert.ok(elements(modal.agentsEl).some(element => element.tagName === 'li' && element.textContent === 'A worker/<img>.js'));
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
    await clickUpdateButton(modal, 'Apply');
    assert.match(updateRowText(modal), /Update applied/i);
    assert.match(updateRowText(modal), /Restart scope.*Targeted/i);
    assert.match(updateRowText(modal), /metadata.*synchronized/i);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    assert.deepEqual(calls.filter(call => call.method === 'POST'), [true, false].map((preview, index) => ({
        url: updateResource,
        method: 'POST',
        credentials: 'include',
        headers: {Accept: 'application/json', 'Content-Type': 'application/json', 'x-ploinky-browser-csrf-token': `proof-${index + 1}`},
        body: {action: 'update_agent', repo: 'AchillesIDE', agent: 'worker', preview},
    })));
});

test('Marketplace shows refused plan codes and prevents Apply', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        preview: () => updateResponse(1, 'host_only', {
            plan: {kind: 'refused', instances: [], reasons: [{code: 'host_only'}, {code: 'image_rebuild_required'}]},
        }),
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Update not possible.*host_only.*image_rebuild_required/s);
    assert.doesNotMatch(updateRowText(modal), /Restart scope/);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    await modal.updateAgent(`${updateEntry.repo}/${updateEntry.agent}`, false);
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Marketplace marks a truncated changed-path list', async t => {
    const {modal} = await createUpdateModal(t, {
        preview: () => updateResponse(0, 'preview', {
            plan: {...wholePlan, changedPaths: [{path: 'worker/deleted.js', status: 'D'}], changedPathsTruncated: true},
        }),
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /worker\/deleted\.js.*and more/s);
    assert.ok(updateButton(modal, 'Apply'));
});

test('Marketplace distinguishes unavailable changed paths from an empty list', async t => {
    const {modal} = await createUpdateModal(t, {
        preview: () => updateResponse(0, 'preview', {
            plan: {...wholePlan, changedPaths: [], changedPathsUnavailable: true},
        }),
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Changed files unavailable/);
    assert.doesNotMatch(updateRowText(modal), /No changed files/);
    assert.ok(updateButton(modal, 'Apply'));
});

test('Marketplace checks the live update route and stays silent when it is disabled', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        listing: () => updateResponse(1, 'agent_updates_disabled', {error: 'agent_updates_disabled'}, 409),
    });
    const read = calls.find(call => call.url === updateResource);
    assert.equal(read?.method, 'GET');
    assert.equal(read?.credentials, 'include');
    assert.equal(updateButton(modal, 'Update'), undefined);
    assert.equal(modal.state.status, '');
});

for (const [exit, outcome, expected] of [
    [3, 'rolled-back', /Update rolled back/i],
    [4, 'recovery-required', /Recovery required.*op-recovery/s],
    [5, 'activated-unproven', /Code activated.*could not.*verify/i],
]) {
    test(`Marketplace displays the ${outcome} apply result`, async t => {
        const {modal} = await createUpdateModal(t, {
            preview: fullPreview,
            result: () => updateResponse(exit, outcome, {
                plan: targetedPlan, codeActivated: exit === 5, ...(exit === 4 ? {recoveryId: 'op-recovery'} : {}),
            }),
        });
        await clickUpdateButton(modal, 'Update');
        await clickUpdateButton(modal, 'Apply');
        assert.match(updateRowText(modal), expected);
        assert.equal(updateButton(modal, 'Apply'), undefined);
    });
}

test('Marketplace reports a reservation and never posts an apply for a refused preview', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        preview: () => updateResponse(1, 'operation_reserved', {error: 'operation_reserved'}, 409),
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Another update is in progress/i);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Marketplace live update reports a reserved listing without offering an action', async t => {
    const {modal} = await createUpdateModal(t, {
        listing: () => updateResponse(1, 'operation_reserved', {error: 'operation_reserved'}, 409),
    });
    assert.match(modal.state.status, /Another update is in progress/i);
    assert.equal(updateButton(modal, 'Update'), undefined);
});

test('Marketplace live update drops the preview when the switch is turned off before apply', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        preview: fullPreview,
        result: () => updateResponse(1, 'agent_updates_disabled', {error: 'agent_updates_disabled'}, 409),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.equal(updateButton(modal, 'Update'), undefined);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    assert.doesNotMatch(updateRowText(modal), /update|restart/i);
    assert.equal(calls.filter(call => call.method === 'POST').length, 2);
});

test('Marketplace live update suppresses duplicate apply while the Router is responding', async t => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const {modal, calls} = await createUpdateModal(t, {
        preview: () => updateResponse(0, 'preview', {plan: {...targetedPlan, changedPaths: []}}),
        result: () => promise,
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Whole-workspace restart not required/i);
    assert.match(updateRowText(modal), /No changed files/i);
    const button = updateButton(modal, 'Apply');
    assert.ok(button);
    const event = {target: {closest: selector => selector === '[data-agent-update-ref]' ? button : null}};
    const pending = modal.handleAgentClick(event);
    await modal.handleAgentClick(event);
    resolve(updateResponse(0, 'succeeded', {plan: targetedPlan, codeActivated: true, metadata: 'synced'}));
    await pending;
    assert.equal(calls.filter(call => call.body?.preview === false).length, 1);
});

test('Marketplace live update preserves another row and its selected mode throughout a preview', async t => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const {modal} = await createUpdateModal(t, {preview: () => promise, canManage: true});
    const otherRow = () => modal.agentsEl.querySelectorAll('[data-marketplace-agent-ref]')
        .find(row => row.dataset.marketplaceAgentRef === 'AllowedOrphan/worker');
    const row = otherRow();
    const mode = row.querySelector('[data-enable-mode-for]');
    mode.value = 'devel';
    const pending = clickUpdateButton(modal, 'Update');
    const whilePending = otherRow();
    resolve(fullPreview());
    await pending;
    assert.equal(whilePending, row);
    assert.equal(otherRow(), row);
    assert.equal(row.querySelector('[data-enable-mode-for]'), mode);
    assert.equal(mode.value, 'devel');
});

test('Marketplace live update preserves success when the next listing is reserved', async t => {
    let initial = true;
    const {modal} = await createUpdateModal(t, {
        listing: () => {
            if (!initial) return updateResponse(1, 'operation_reserved', {error: 'operation_reserved'}, 409);
            initial = false;
            return enabledListing();
        },
        preview: fullPreview,
        result: () => updateResponse(0, 'succeeded', {plan: targetedPlan, codeActivated: true, metadata: 'synced'}),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.match(updateRowText(modal), /Update applied/i);
    assert.match(modal.state.status, /Another update is in progress/i);
    assert.equal(updateButton(modal, 'Apply'), undefined);
});

test('Marketplace live update reads the whole-workspace result without replaying Apply', async t => {
    const {modal, calls, apply} = await beginObservedUpdate(t, {
        result: () => runningUpdate('10'),
        operation: (url, options, modal) => {
            assert.equal(url, `${updateResource}?operation=${operationId}`);
            assert.equal(options.credentials, 'include');
            assert.ok(!options.method || options.method === 'GET');
            assert.match(updateRowText(modal), /Update in progress/);
            return updateResponse(4, 'recovery-required', {plan: wholePlan, recoveryId: 'whole-recovery'});
        },
    });
    await tickObserver(t, 10_000);
    await apply;
    assert.match(updateRowText(modal), /Recovery required.*whole-recovery/s);
    assert.equal(calls.filter(call => call.body?.preview === false).length, 1);
    assert.equal(calls.filter(call => call.url.includes('?operation=')).length, 1);
});

test('Marketplace live update uses the browser mutation proof even for a local administrator', async t => {
    const {modal, calls} = await createUpdateModal(t, {preview: fullPreview, canManage: true});
    const origin = 'http://localhost:8080';
    globalThis.__marketplaceFetchMarketplaceProof = options => fetchMarketplaceProof({
        ...options, expectedOrigin: origin,
        fetchImplementation: async () => Response.json({
            ok: true, adminControl: {origin, csrfToken: 'admin-proof'},
            browserMutation: {origin, csrfToken: 'browser-proof', hostRouteKey: 'workspace', generation: 'generation-a'},
        }),
    });
    await clickUpdateButton(modal, 'Update');
    const {headers} = calls.find(call => call.method === 'POST');
    assert.equal(headers['x-ploinky-browser-csrf-token'], 'browser-proof');
    assert.equal(headers['x-ploinky-csrf-token'], undefined);
});

test('Marketplace live update stops observing a reported terminal worker failure', async t => {
    let reads = 0;
    const {modal, apply} = await beginObservedUpdate(t, {
        operation: () => {
            assert.equal(++reads, 1);
            return updateResponse(1, 'agent_update_worker_failed', {error: 'agent_update_worker_failed'}, 503);
        },
    });
    await tickObserver(t, 10_000);
    await apply;
    assert.match(updateRowText(modal), /Update failed: agent_update_worker_failed/);
    assert.equal(reads, 1);
});

test('Marketplace budget reports a limited listing and keeps the apply result and Update action', async t => {
    let lists = 0;
    const {modal} = await createUpdateModal(t, {
        listing: () => ++lists === 1 ? enabledListing() : updateResponse(1, 'agent_update_rate_exceeded', {}, 429),
        preview: fullPreview,
        result: () => updateResponse(0, 'succeeded', {plan: targetedPlan, codeActivated: true}),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.match(modal.state.status, /Update status temporarily unavailable/);
    assert.match(updateRowText(modal), /Update applied/);
    assert.ok(updateButton(modal, 'Update'));
});

test('Marketplace budget treats observation 429 as pending and waits for Retry-After before trying again', async t => {
    let reads = 0;
    const {modal, calls, apply} = await beginObservedUpdate(t, {
        operation: () => ++reads === 1
            ? updateResponse(1, 'agent_update_rate_exceeded', {}, 429, {'Retry-After': '17'})
            : updateResponse(0, 'succeeded', {plan: wholePlan, codeActivated: true}),
    });
    await tickObserver(t, 10_000);
    assert.equal(reads, 1);
    assert.match(updateRowText(modal), /Update in progress/);
    await tickObserver(t, 16_999);
    assert.equal(reads, 1);
    await tickObserver(t, 1);
    await apply;
    assert.equal(reads, 2);
    assert.match(updateRowText(modal), /Update applied/);
    assert.equal(calls.filter(call => call.body?.preview === false).length, 1);
});

test('Marketplace budget respects Retry-After and the 10-second floor across a long-running 202', async t => {
    const reads = [];
    const {modal, apply} = await beginObservedUpdate(t, {
        result: () => runningUpdate('13'),
        operation: () => {
            reads.push(Date.now());
            if (reads.length === 1) return runningUpdate('1');
            if (reads.length === 2) return runningUpdate(new Date(Date.now() + 18_000).toUTCString());
            return updateResponse(0, 'succeeded', {plan: wholePlan, codeActivated: true});
        },
    });
    const start = Date.now();
    for (const [index, interval] of [13_000, 10_000, 18_000].entries()) {
        await tickObserver(t, interval - 1);
        assert.equal(reads.length, index);
        await tickObserver(t, 1);
        assert.equal(reads.length, index + 1);
    }
    await apply;
    assert.deepEqual(reads, [13_000, 23_000, 41_000].map(elapsed => start + elapsed));
    assert.match(updateRowText(modal), /Update applied/);
});

test('Marketplace budget shows an exit-1 apply outcome and refusal reasons after a good preview', async t => {
    const {modal, calls} = await createUpdateModal(t, {
        preview: fullPreview,
        result: () => updateResponse(1, 'host_only', {
            plan: {kind: 'refused', instances: [], reasons: [{code: 'host_only'}, {code: 'image_rebuild_required'}]},
        }),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.match(updateRowText(modal), /Update failed: host_only.*image_rebuild_required/s);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    assert.equal(calls.filter(call => call.body?.preview === false).length, 1);
});

test('Marketplace budget reports a recovery ID and outcome from a direct 503 apply', async t => {
    const {modal} = await createUpdateModal(t, {
        preview: fullPreview,
        result: () => updateResponse(1, 'agent_update_worker_lost', {recoveryId: 'direct-recovery'}, 503),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.match(updateRowText(modal), /Update failed: agent_update_worker_lost.*Recovery ID: direct-recovery/s);
});

test('Marketplace budget retains a recovery ID when the update response has no outcome', async t => {
    const {modal} = await createUpdateModal(t, {
        preview: fullPreview,
        result: () => Response.json({recoveryId: 'error-recovery'}, {status: 503}),
    });
    await clickUpdateButton(modal, 'Update');
    await clickUpdateButton(modal, 'Apply');
    assert.match(updateRowText(modal), /The update result is unavailable.*Recovery ID: error-recovery/s);
});

test('Marketplace budget retains a recovery ID on a refused preview', async t => {
    const {modal} = await createUpdateModal(t, {
        preview: () => updateResponse(1, 'host_only', {
            plan: {kind: 'refused', instances: [], reasons: [{code: 'host_only'}]},
            recoveryId: 'preview-recovery',
        }),
    });
    await clickUpdateButton(modal, 'Update');
    assert.match(updateRowText(modal), /Update not possible.*host_only.*Recovery ID: preview-recovery/s);
    assert.equal(updateButton(modal, 'Apply'), undefined);
});

test('Marketplace budget retains a recovery ID from a generic observation error', async t => {
    const {modal, apply} = await beginObservedUpdate(t, {
        operation: () => Response.json({recoveryId: 'poll-error'}, {status: 503}),
    });
    await tickObserver(t, 10_000);
    assert.match(updateRowText(modal), /The update result is unavailable.*Recovery ID: poll-error/s);
    await apply;
});

test('Marketplace budget hides update controls when the switch turns off during observation', async t => {
    let reads = 0;
    const {modal, calls, apply} = await beginObservedUpdate(t, {
        operation: () => {
            reads += 1;
            return updateResponse(1, 'agent_updates_disabled', {error: 'agent_updates_disabled'}, 409);
        },
    });
    await tickObserver(t, 10_000);
    await apply;
    assert.equal(modal.state.agentUpdate, null);
    assert.equal(updateButton(modal, 'Update'), undefined);
    assert.equal(updateButton(modal, 'Apply'), undefined);
    await tickObserver(t, 20_000);
    assert.equal(reads, 1);
    assert.equal(calls.filter(call => call.body?.preview === false).length, 1);
});

test('Marketplace budget stops observing an exit-1 result with a stable outcome on a 503', async t => {
    let reads = 0;
    const {modal, apply} = await beginObservedUpdate(t, {
        operation: () => {
            reads += 1;
            return updateResponse(1, 'edge_generation_changed', {recoveryId: 'observed-recovery'}, 503);
        },
    });
    await tickObserver(t, 10_000);
    assert.match(updateRowText(modal), /Update failed: edge_generation_changed.*Recovery ID: observed-recovery/s);
    await apply;
    await tickObserver(t, 20_000);
    assert.equal(reads, 1);
});
