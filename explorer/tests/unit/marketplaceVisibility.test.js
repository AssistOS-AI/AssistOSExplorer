import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {getVisibleMarketplaceCatalog} from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceVisibility.js';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {Element, elements} from '../helpers/marketplaceDom.js';
import {marketplaceCatalog, hiddenRepositoryNames, visibleRepositoryNames, visibleAgentRefs} from '../helpers/marketplaceCatalog.js';

function renderedRefs(modal) {
    return elements(modal.agentsEl).map(row => row.dataset.marketplaceAgentRef).filter(Boolean);
}

function repositoryNotes(modal) {
    return Object.fromEntries(elements(modal.repositoriesEl).filter(row => row.dataset.marketplaceRepoName).map(row => {
        const note = row.querySelector('.marketplace-meta');
        return [row.dataset.marketplaceRepoName, note.hidden ? '' : note.textContent];
    }));
}

// Agents tab: the repository label of every listed row. Repositories tab: every listed repository.
function renderedRepos(modal, tab) {
    const className = tab === 'agents' ? 'marketplace-agent-repo' : 'marketplace-title';
    return elements(tab === 'agents' ? modal.agentsEl : modal.repositoriesEl)
        .filter(row => row.className.split(' ').includes(className)).map(row => row.textContent);
}

function repositoryRows(modal) {
    return elements(modal.repositoriesEl).filter(row => row.dataset.marketplaceRepoName);
}

function groupRefs(modal) {
    return Object.fromEntries(modal.agentsEl.children.map(section => [section.dataset.agentGroup,
        elements(section).map(row => row.dataset.marketplaceAgentRef).filter(Boolean)]));
}

async function createModal(t) {
    const originalDocument = globalThis.document;
    globalThis.document = {createElement: tag => new Element(tag)};
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector() {}}, () => {});
    modal.repositoriesEl = new Element('div');
    modal.agentsEl = new Element('div');
    modal.state.marketplace = marketplaceCatalog();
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

test('Marketplace keeps distinct local repositories, counts and lifecycle refs despite similar visibility identities', async (t) => {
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
    modal.renderState();
    assert.deepEqual(groupRefs(modal), {running: ['tools/worker', 'Tools/worker'], stopped: [], available: ['tools.git/worker']});
    assert.deepEqual(renderedRepos(modal, 'agents'), ['tools', 'Tools', 'tools.git']);
    assert.deepEqual(repositoryRows(modal).map(row => (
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
    assert.deepEqual(groupRefs(modal), {
        running: visibleRepositoryNames.map(name => `${name}/worker`), stopped: [], available: ['AllowedOrphan/worker', 'Standalone'],
    });
    assert.deepEqual(renderedRepos(modal, 'agents'), [...visibleRepositoryNames, 'AllowedOrphan', '(No repository)']);
    const installedFirst = ['AchillesIDE', 'AchillesCLI', 'proxies', 'basic-tools', 'mixed-source', 'skill-tools'];
    assert.deepEqual(renderedRepos(modal, 'repos'), installedFirst);
    assert.deepEqual(modal.repositoriesEl.children.map(section => section.dataset.repoGroup), ['installed', 'available']);
    modal.switchRepoKindTab({currentTarget: {dataset: {repoKindTab: 'others'}}});
    assert.deepEqual(renderedRepos(modal, 'repos'), ['resources']);
    modal.switchRepoKindTab({currentTarget: {dataset: {repoKindTab: 'skills'}}});
    assert.equal(modal.state.activeRepoKindTab, 'agents', 'a stale skills selection returns to Agent Repos');
    assert.deepEqual(renderedRepos(modal, 'repos'), installedFirst);
    const html = await fs.readFile(new URL('../../IDE-plugins/marketplace/components/marketplace-modal/marketplace-modal.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /Skills Repos|data-repo-kind-tab="skills"/);
    assert.match(elements(modal.repositoriesEl).map(row => row.textContent).join(' '), /1 enabled agent will be removed/);
    assert.doesNotMatch(elements(modal.repositoriesEl).map(row => row.textContent).join(' '), /99 enabled/);
});

test('Marketplace search cannot restore hidden groups or entries, while allowed matches remain searchable', async (t) => {
    const modal = await createModal(t);
    for (const query of [...hiddenRepositoryNames, 'alias-', 'custom-skills', 'hidden-skill', 'worker']) {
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
    assert.match(elements(modal.agentsEl).map(item => item.textContent).join(' '), /No agents or repositories match/);
    modal.state.agentSearchQuery = '';
    modal.renderAgents();
    assert.deepEqual(renderedRefs(modal), visibleAgentRefs, 'clearing the search restores every group');

    modal.handleRepoSearchInput({target: {value: 'SKILL-tools'}});
    t.mock.timers.tick(500);
    assert.deepEqual(renderedRepos(modal, 'repos'), ['skill-tools']);
    modal.state.repoSearchQuery = 'alias-';
    modal.renderRepositories();
    assert.deepEqual(renderedRepos(modal, 'repos'), []);
    assert.match(elements(modal.repositoriesEl).map(item => item.textContent).join(' '), /No repositories match/);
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
    catalog.repositories.find(repo => repo.name === 'proxies').kind = 'skills';
    modal.mergeMarketplaceSnapshot({ repositories: structuredClone(catalog.repositories) });
    assert.ok(!renderedRefs(modal).includes('proxies/worker'));
    assert.ok(!renderedRepos(modal, 'repos').includes('proxies'), 'repository refresh updates the Repos tab');
    assert.ok(renderedRefs(modal).includes('AchillesCLI/worker'));
    catalog.repositories.find(repo => repo.name === 'AchillesCLI').kind = 'mixed';
    modal.mergeMarketplaceSnapshot({ repositories: structuredClone(catalog.repositories) });
    assert.ok(renderedRefs(modal).includes('AchillesCLI/worker'), 'an agent repository that gains skills stays listed');
    assert.ok(renderedRepos(modal, 'repos').includes('AchillesCLI'));
});

test('Mixed sources are listed as agent repositories, also under an alias, unless a named or skill-source exclusion matches', async (t) => {
    const url = 'git@github.com:Axiologic/ScriptaHubAgent.git';
    const repositories = [
        {name: 'ScriptaHubAgent', url, kind: 'mixed'},
        {name: 'books', url, kind: 'mixed'},
        {name: 'bizanso', url: 'https://github.com/Axiologic/bizanso.git', kind: 'mixed'},
        {name: 'copilot-agents', kind: 'mixed'},
        {name: 'docs-local', url: 'https://github.com/AssistOS-AI/DocumentationSkills.git', kind: 'mixed'},
        {name: 'shared-skills', url: 'https://example.test/team/shared.git', kind: 'skills'},
        {name: 'shared-local', url: 'git@example.test:team/shared.git', kind: 'mixed'},
    ];
    const agents = repositories.map(({name: repo}) => ({
        ref: `${repo}/worker`, repo, name: 'worker', active: true,
    }));
    const catalog = getVisibleMarketplaceCatalog({repositories, agents});
    assert.deepEqual(catalog.repositories.map(repo => [repo.name, repo.kind, repo.activeAgentsCount]), [
        ['ScriptaHubAgent', 'agents', 1],
        ['books', 'agents', 1],
        ['bizanso', 'agents', 1],
    ]);
    assert.deepEqual(catalog.agents.map(agent => agent.ref), ['ScriptaHubAgent/worker', 'books/worker', 'bizanso/worker']);
    assert.equal(repositories[0].kind, 'mixed', 'the router catalog is not modified');

    const modal = await createModal(t);
    modal.fetchMarketplaceHalf = async resource => (resource === 'agents'
        ? {agents: structuredClone(agents), enabledAgents: []}
        : {repositories: structuredClone(repositories)});
    await modal.loadMarketplace();
    assert.deepEqual(renderedRefs(modal), ['ScriptaHubAgent/worker', 'books/worker', 'bizanso/worker']);
    assert.deepEqual(renderedRepos(modal, 'repos'), ['ScriptaHubAgent', 'books', 'bizanso']);
});

test('Uninstall notes say what happens to the skills of an installed mixed repository', async (t) => {
    const repositories = [
        {name: 'managed-mixed', kind: 'mixed', installed: true, url: 'https://example.test/managed-mixed.git'},
        {name: 'bizanso', displayName: './bizanso', workspacePath: './bizanso', kind: 'mixed', installed: true},
        {name: 'remote-mixed', kind: 'mixed', installed: false, url: 'https://example.test/remote-mixed.git'},
        {name: 'plain-agents', kind: 'agents', installed: true},
    ];
    const agents = repositories.map(({name: repo}) => ({ref: `${repo}/worker`, repo, name: 'worker', active: false}));
    const modal = await createModal(t);
    modal.fetchMarketplaceHalf = async resource => (resource === 'agents'
        ? {agents: structuredClone(agents), enabledAgents: [{repoName: 'managed-mixed', agentName: 'worker', type: 'agent'}]}
        : {repositories: structuredClone(repositories)});
    await modal.loadMarketplace();
    assert.deepEqual(repositoryNotes(modal), {
        'managed-mixed': '1 enabled agent will be removed if this repo is uninstalled. Uninstalling also deletes the skills in this repo.',
        bizanso: 'Uninstalling keeps its files, including its skills, in ./bizanso.',
        'remote-mixed': '',
        'plain-agents': '',
    });

    const rows = repositoryRows(modal);
    repositories[3].kind = 'mixed';
    modal.mergeMarketplaceSnapshot({repositories: structuredClone(repositories)});
    assert.deepEqual(repositoryRows(modal), rows, 'gaining skills updates the note in place');
    assert.equal(repositoryNotes(modal)['plain-agents'], 'Uninstalling also deletes the skills in this repo.');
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
    modal.toggleAgentGroup('available');
    const collapsed = modal.state.collapsedGroups;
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
    assert.equal(modal.state.collapsedGroups, collapsed);
    assert.equal(status.textContent, 'Disabled');
    assert.equal(status.title, 'Disabled by administrator.');
    assert.equal(toggle.textContent, 'Disabling...');
    assert.equal(toggle['aria-disabled'], 'true');
    assert.notEqual(toggle.disabled, true, 'a natively disabled button would lose the focus of the press');
    assert.deepEqual(groupRefs(modal).available.includes(agent.ref), true, 'the row moves to the group of its new state');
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
    assert.equal(modal.state.collapsedGroups, collapsed);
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
