import test from 'node:test';
import assert from 'node:assert/strict';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {Element} from '../helpers/marketplaceDom.js';
import {agentCheckout, agentSyncState} from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceAgentModel.js';

const ref = 'repo/worker';
const checkout = './work-tree';
const path = '/workspace/work-tree';
const branch = {branch: 'main', upstream: 'origin/main'};
const clean = {staged: [], unstaged: [], untracked: [], conflicted: [], ignored: ['build']};
const available = {available: true};
const instance = alias => ({alias, running: true, restart: available, reinstall: available});
const worker = {ref, repo: 'repo', name: 'worker', active: true, instances: [instance('')]};
const repo = {name: 'repo', installed: true, workspacePath: checkout, displayName: 'Repository alias'};

async function fixture(t, {aliases = [''], incoming = 1, changeCatalog, toolResult} = {}) {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const events = [];
    const catalog = {
        permissions: {canManage: true, production: false, canRestart: true, canReinstall: true},
        repositories: [{...repo}],
        agents: [{...worker, instances: aliases.map(instance)}, {...worker, ref: 'repo/other', name: 'other'}],
    };
    const replace = (key, value) => {
        const previous = globalThis[key];
        globalThis[key] = value;
        t.after(() => {
            if (previous === undefined) delete globalThis[key];
            else globalThis[key] = previous;
        });
    };
    replace('document', {createElement: tag => new Element(tag), activeElement: null});
    let behind = incoming;
    const client = {
        async callTool(name, args) {
            events.push([name, args]);
            const result = {
                git_info: {...branch, repoPath: path, repoRelativePath: ''},
                git_fetch: {remote: 'origin'},
                git_status: {...branch, ahead: 0, behind, mergeInProgress: false, status: clean},
                git_pull: {},
            }[name];
            if (name === 'git_pull') behind = 0;
            const value = {ok: true, ...result};
            return {content: [{type: 'text', text: JSON.stringify(toolResult ? await toolResult(name, value) : value)}]};
        },
    };
    replace('window', {webSkel: {appServices: {getClient: name => name === 'gitAgent' ? client : null}}});
    replace('__marketplaceFetchMarketplaceProof', async () => {
        events.push(['proof']);
        return {header: 'x-proof', csrfToken: 'fixture'};
    });
    replace('fetch', async (url, options) => {
        if (options.method === 'POST') {
            events.push(['POST', url, JSON.parse(options.body), options.headers]);
        } else {
            const resource = url.split('/').at(-1);
            events.push([resource]);
            if (resource === 'repos') {
                changeCatalog?.(catalog);
                return Response.json({ok: true, marketplace: {repositories: catalog.repositories}});
            }
        }
        return Response.json({ok: true, marketplace: {agents: catalog.agents, permissions: catalog.permissions}});
    });
    const modal = new MarketplaceModal(new Element('div'), () => {});
    Object.assign(modal, {
        agentsEl: new Element('div'), repositoriesEl: new Element('div'), statusEl: new Element('p'),
        scheduleAgentStatusRefresh() {},
    });
    modal.state.marketplace = structuredClone(catalog);
    modal.renderState();
    const row = () => modal.agentRow(ref);
    const buttons = () => row().querySelectorAll('[data-agent-action]').filter(button => !button.parentNode.hidden);
    const click = (button = buttons()[0]) => modal.handleAgentClick({target: {closest: selector => selector === '[data-agent-action]' ? button : null}});
    const note = () => row().querySelector('.marketplace-agent-note').dataset.noteText;
    const operations = () => events.map(([name]) => name);
    return {modal, events, click, buttons, note, operations};
}

test('Sync Code pulls once for the shared checkout without requesting a lifecycle action', async t => {
    const {buttons, click, events, operations, note} = await fixture(t, {aliases: ['', 'blue']});
    const [sync, restart, reinstall] = buttons();
    assert.equal(buttons().filter(button => button.dataset.agentAction === 'sync_code').length, 1);
    assert.equal(sync.textContent, 'Sync Code');
    assert.equal(sync['aria-disabled'], 'false');
    assert.match(sync.title, /whole repository/);
    sync.focus();
    const running = click();
    assert.equal(sync['aria-busy'], 'true');
    assert.equal(restart['aria-disabled'], 'true');
    assert.equal(reinstall['aria-disabled'], 'true');
    await click();
    await click(restart);
    await click(reinstall);
    await running;
    assert.deepEqual(operations(), [
        'repos', 'agents', 'git_info', 'git_fetch', 'git_status', 'git_pull', 'git_status', 'git_info', 'agents',
    ]);
    assert.deepEqual(events.slice(2, 8), [
        ['git_info', {path: checkout}], ['git_fetch', {path}], ['git_status', {path, includeAhead: true}],
        ['git_pull', {path, ffOnly: true, rebase: false}], ['git_status', {path, includeAhead: true}], ['git_info', {path: checkout}],
    ]);
    assert.equal(note(), 'Code updated.');
    assert.equal(globalThis.document.activeElement, sync);
    assert.equal(sync['aria-busy'], 'false');
    assert.equal(restart['aria-disabled'], 'false');
    assert.equal(reinstall['aria-disabled'], 'false');
});

for (const action of ['restart_agent', 'reinstall_agent']) {
    test(`an up-to-date sync leaves ${action} to a separate press`, async t => {
        const {click, events, operations, note, buttons} = await fixture(t, {incoming: 0, aliases: ['blue']});
        await click();
        assert.deepEqual(operations(), ['repos', 'agents', 'git_info', 'git_fetch', 'git_status', 'git_info', 'agents']);
        assert.equal(note(), 'Code already up to date.');
        await click(buttons().find(button => button.dataset.agentAction === action));
        assert.deepEqual(operations().slice(-2), ['proof', 'POST']);
        const [, url, body, headers] = events.at(-1);
        assert.equal(url, '/api/marketplace/agents');
        assert.deepEqual(body, {action, agentRef: ref, alias: 'blue'});
        assert.equal(headers['x-proof'], 'fixture');
        assert.equal(headers.Prefer, 'respond-async');
    });
}

test('Sync Code is independent of restart availability and never enables a disabled agent', async t => {
    const {modal, click, operations, note} = await fixture(t, {changeCatalog(catalog) {
        catalog.permissions.canRestart = false;
        catalog.agents[0].active = false;
        catalog.agents[0].instances = [];
    }});
    await click();
    assert.equal(operations().includes('git_pull'), true);
    assert.equal(operations().includes('POST'), false);
    assert.equal(modal.catalogAgent(ref).active, false);
    assert.equal(note(), 'Code updated.');
});

test('sync eligibility requires explicit management access outside production', () => {
    for (const permissions of [{}, {canManage: true}, {canManage: false, production: false}, {canManage: true, production: true}]) {
        assert.equal(agentSyncState(worker, {repositories: [repo], permissions}).available, false);
    }
});

test('only a unique, installed, exact workspace checkout can be updated', () => {
    assert.equal(agentCheckout(worker, [{...repo, workspacePath: '/workspace/work-tree'}]), checkout);
    for (const workspacePath of ['', './', '../wrong', './.ploinky', './repo/child', './repo\\child', '/outside/repo', './..', null]) {
        assert.equal(agentCheckout(worker, [{...repo, workspacePath}]), '');
    }
    for (const repositories of [[repo, repo], [{...repo, installed: false}], [{...repo, name: 'Repo'}], []]) {
        assert.equal(agentCheckout(worker, repositories), '');
    }
    assert.equal(agentCheckout({...worker, ref: 'other/worker'}, [repo]), '');
});

for (const [label, stage, overrides] of [
    ['nested directory', 'git_info', {repoRelativePath: 'child'}],
    ['missing root evidence', 'git_info', {repoRelativePath: undefined}],
    ['detached HEAD', 'git_info', {branch: 'HEAD'}],
    ['missing upstream', 'git_info', {upstream: null}],
    ['skipped fetch', 'git_fetch', {skipped: true}],
    ['fetch error', 'git_fetch', {ok: false, error: 'private details'}],
    ['changed branch', 'git_status', {branch: 'next'}],
    ['changed upstream', 'git_status', {upstream: 'origin/next'}],
    ['unknown incoming count', 'git_status', {behind: null}],
    ['divergent commits', 'git_status', {ahead: 1}],
    ['unfinished merge', 'git_status', {mergeInProgress: true}],
    ['missing status', 'git_status', {status: {}}],
    ...['staged', 'unstaged', 'untracked', 'conflicted'].map(key => [key, 'git_status', {status: {...clean, [key]: ['file']}}]),
    ['unconfirmed pull', 'git_pull', {ok: false, error: 'private details'}],
]) {
    test(`Sync Code stops at ${label} and leaves the instance alone`, async t => {
        const {click, operations, note, buttons} = await fixture(t, {
            toolResult: (name, value) => name === stage ? {...value, ...overrides} : value,
        });
        await click();
        assert.equal(operations().filter(name => name.startsWith('git_')).at(-1), stage);
        assert.equal(operations().includes('POST'), false);
        assert.ok(note());
        assert.doesNotMatch(note(), /Code updated|already up to date/);
        assert.doesNotMatch(note(), /private details/);
        assert.equal(buttons()[1]['aria-disabled'], 'false');
    });
}

for (const [label, mutate] of [
    ['permission revoked', catalog => { catalog.permissions.canManage = false; }],
    ['production', catalog => { catalog.permissions.production = true; }],
    ['removed repository', catalog => { catalog.repositories = []; }],
    ['changed checkout', catalog => { catalog.repositories[0].workspacePath = './elsewhere'; }],
    ['restart in progress', catalog => { catalog.agents[0].instances[0].pendingAction = 'restart_agent'; }],
]) {
    test(`Sync Code rechecks before Git when ${label}`, async t => {
        const {click, operations, modal} = await fixture(t, {changeCatalog: mutate});
        await click();
        assert.equal(operations().includes('git_info'), false);
        assert.equal(operations().includes('POST'), false);
        assert.equal(modal.state.agentMutationBusyRef, '');
        assert.ok(Object.values(modal.state.agentNotes).some(note => note.type === 'error'));
    });
}

test('a verification failure after a successful pull reports the partial outcome', async t => {
    const {click, note, operations} = await fixture(t, {toolResult(name, value) {
        if (name === 'git_status' && value.behind === 0) throw new Error('private details');
        return value;
    }});
    await click();
    assert.match(note(), /pull finished/i);
    assert.doesNotMatch(note(), /private details/);
    assert.equal(operations().includes('POST'), false);
});

for (const stage of ['git_fetch', 'git_pull']) {
    test(`closing Marketplace during ${stage} prevents all subsequent steps`, async t => {
        const {modal, click, operations} = await fixture(t, {toolResult(name, value) {
            if (name === stage) modal.afterUnload();
            return value;
        }});
        await click();
        assert.equal(operations().at(-1), stage);
        assert.equal(modal.state.agentMutationBusyRef, '');
    });
}
