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

async function fixture(t, {aliases = [''], incoming = 1, changeCatalog, toolResult, syncSource, syncResponse, managed = false, onProof} = {}) {
    const {MarketplaceModal} = await loadMarketplaceModal();
    const events = [];
    const catalog = {
        permissions: {canManage: true, production: false, canRestart: true, canReinstall: true},
        repositories: [{...repo, ...(managed ? {workspacePath: ''} : {}), ...(syncSource === undefined ? {} : {syncSource})}],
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
        await onProof?.(events.filter(event => event[0] === 'proof').length);
        return {header: 'x-proof', csrfToken: 'fixture'};
    });
    replace('fetch', async (url, options) => {
        if (options.method === 'POST') {
            events.push(['POST', url, JSON.parse(options.body), options.headers]);
            if (syncResponse) return Response.json(await syncResponse(JSON.parse(options.body)));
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
    modal.agentsEl.removeEventListener = () => {};
    modal.repositoriesEl.removeEventListener = () => {};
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


test('Router sync uses the repository identity and a fresh proof', async t => {
    const sourceId = 'a'.repeat(64);
    const {click, events, note} = await fixture(t, {syncSource: sourceId, syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'updated', stashKept: true}})});
    await click();
    const posts = events.filter(event => event[0] === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0][1], '/api/marketplace/repos');
    assert.deepEqual(posts[0][2], {action: 'sync_code', name: 'repo', sourceId});
    assert.equal(posts[0][3]['x-proof'], 'fixture');
    assert.match(note(), /backup stash/);
    assert.equal(events.some(event => event[0] === 'git_info'), false);
});

test('an empty Router identity never falls back to Git', async t => {
    const {click, operations} = await fixture(t, {syncSource: ''});
    await click();
    assert.equal(operations().includes('git_info'), false);
    assert.equal(operations().includes('POST'), false);
});


test('dirty Router sync requires explicit consent and sends a fresh proof', async t => {
    const sourceId = 'b'.repeat(64);
    const confirmation = '12345678-1234-1234-1234-123456789abc';
    const {modal, click, events} = await fixture(t, {syncSource: sourceId, syncResponse: async body => ({ok: true, action: 'sync_code', result: body.confirmation ? {name: 'repo', status: 'updated'} : {name: 'repo', status: 'stash_required', branch: 'main', incoming: 2, confirmation}})});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
    const note = modal.agentRow(ref).querySelector('.marketplace-agent-note');
    assert.match(note.dataset.noteText, /2 incoming commits on main/);
    assert.match(note.dataset.noteText, /Pause other edits/);
    note.children.find(child => child.textContent === 'Stash & Sync').listeners.click[0]();
    await running;
    const posts = events.filter(event => event[0] === 'POST');
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1][2], {action: 'sync_code', name: 'repo', sourceId, confirmation});
    assert.equal(events.filter(event => event[0] === 'proof').length, 2);
});

test('repeated actions cannot replace confirmation and Escape cancels it', async t => {
    const sourceId = 'c'.repeat(64);
    const {modal, click, events, buttons} = await fixture(t, {syncSource: sourceId, aliases: ['', 'blue'], syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'stash_required', branch: 'main', incoming: 1, confirmation: '12345678-1234-1234-1234-123456789abc'}})});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    const note = modal.agentRow(ref).querySelector('.marketplace-agent-note');
    assert.match(note.dataset.noteText, /1 incoming commit on main/);
    const cancel = note.children.find(child => child.textContent === 'Cancel');
    assert.equal(globalThis.document.activeElement, cancel);
    await click();
    await click(buttons().find(button => button.dataset.agentAction === 'restart_agent'));
    assert.equal(note.children.includes(cancel), true);
    note.onkeydown({key: 'Escape', preventDefault() {}});
    await running;
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
    assert.equal(globalThis.document.activeElement, buttons()[0]);
});

test('leaving the list before a response prevents a late confirmation', async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const {modal, click, events} = await fixture(t, {syncSource: 'd'.repeat(64), syncResponse: async () => { await pending; return {ok: true, action: 'sync_code', result: {name: 'repo', status: 'stash_required', branch: 'main', incoming: 2, confirmation: '12345678-1234-1234-1234-123456789abc'}}; }});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    modal.switchTab({currentTarget: {dataset: {tab: 'repos'}}});
    release();
    await running;
    assert.equal(modal.pendingSyncConfirm, undefined);
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
    assert.equal(modal.state.agentMutationBusyRef, '');
});

test('unloading during confirmation sends no further request', async t => {
    const {modal, click, events} = await fixture(t, {syncSource: 'e'.repeat(64), syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'stash_required', branch: 'main', incoming: 1, confirmation: '12345678-1234-1234-1234-123456789abc'}})});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    modal.afterUnload();
    await running;
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
});

for (const response of [{ok: true, result: {name: 'repo', status: 'updated'}}, {ok: true, action: 'sync_code', result: {name: 'other', status: 'updated'}}, {ok: false, error: 'refused', message: 'Sync refused.'}]) {
    test('invalid or refused Router response never falls back to Git', async t => {
        const {click, operations, note} = await fixture(t, {syncSource: 'f'.repeat(64), syncResponse: async () => response});
        await click();
        assert.equal(operations().filter(name => name === 'POST').length, 1);
        assert.equal(operations().includes('git_info'), false);
        assert.doesNotMatch(note(), /Code updated/);
    });
}


test('managed repository sync shows progress on all shared agents', async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const {modal, click} = await fixture(t, {managed: true, syncSource: '1'.repeat(64), syncResponse: async () => { await pending; return {ok: true, action: 'sync_code', result: {name: 'repo', status: 'current'}}; }});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    for (const agentRef of ['repo/worker', 'repo/other']) assert.equal(modal.agentRow(agentRef).querySelector('.marketplace-action-sync').textContent, 'Syncing…');
    release();
    await running;
});

test('changed source before consent blocks the confirmed POST', async t => {
    let changed = false;
    const {modal, click, events} = await fixture(t, {syncSource: '2'.repeat(64), changeCatalog(catalog) { if (changed) catalog.repositories[0].syncSource = '3'.repeat(64); }, syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'stash_required', branch: 'main', incoming: 1, confirmation: '12345678-1234-1234-1234-123456789abc'}})});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    changed = true;
    modal.agentRow(ref).querySelector('.marketplace-agent-note').children.find(child => child.textContent === 'Stash & Sync').listeners.click[0]();
    await running;
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
    assert.equal(events.filter(event => event[0] === 'proof').length, 1);
});

test('a stale sync button cannot target a replacement source', async t => {
    const {modal, click, buttons, events} = await fixture(t, {syncSource: '4'.repeat(64)});
    const old = buttons()[0];
    const next = structuredClone(modal.state.marketplace);
    next.repositories[0].syncSource = '5'.repeat(64);
    modal.applyMarketplaceSnapshot(next);
    await click(old);
    assert.equal(events.filter(event => event[0] === 'POST').length, 0);
});


test('leaving during the confirmation proof does not send the second POST', async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const {modal, click, events} = await fixture(t, {syncSource: '6'.repeat(64), onProof: async count => { if (count === 2) await pending; }, syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'stash_required', branch: 'main', incoming: 1, confirmation: '12345678-1234-1234-1234-123456789abc'}})});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    modal.agentRow(ref).querySelector('.marketplace-agent-note').children.find(child => child.textContent === 'Stash & Sync').listeners.click[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.filter(event => event[0] === 'proof').length, 2);
    modal.switchTab({currentTarget: {dataset: {tab: 'repos'}}});
    release();
    await running;
    assert.equal(events.filter(event => event[0] === 'POST').length, 1);
});

test('a search queued before Sync Code cancels confirmation when it hides the row', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {modal, click, events} = await fixture(t, {
        syncSource: '8'.repeat(64),
        syncResponse: async () => ({ok: true, action: 'sync_code', result: {
            name: 'repo', status: 'stash_required', branch: 'main', incoming: 1,
            confirmation: '12345678-1234-4234-8234-123456789abc',
        }}),
    });
    modal.handleAgentSearchInput({target: {value: 'other'}});
    const running = click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(modal.pendingSyncConfirm);
    t.mock.timers.tick(200);
    assert.equal(modal.agentRow(ref), null);
    assert.equal(modal.pendingSyncConfirm, null);
    await running;
    assert.equal(modal.state.agentMutationBusyRef, '');
    assert.equal(events.filter(([name]) => name === 'POST').length, 1);
});

test('Sync Code remains bound to its repository when a pending restart finishes', async t => {
    const sourceId = '9'.repeat(64);
    const {modal, click, events} = await fixture(t, {
        managed: true, syncSource: sourceId,
        syncResponse: async () => ({ok: true, action: 'sync_code', result: {name: 'repo', status: 'current'}}),
    });
    const ready = modal.state.marketplace;
    const pending = structuredClone(ready);
    pending.agents[0].instances[0].pendingAction = 'restart_agent';
    // Simulate mounting the panel while another administrator is restarting this agent.
    modal.agentRows.clear();
    modal.applyMarketplaceSnapshot(pending);
    modal.renderAgents();
    const button = modal.agentRow(ref).querySelector('.marketplace-action-sync');
    assert.equal(button['aria-disabled'], 'true');
    modal.applyMarketplaceSnapshot(ready);
    assert.equal(button['aria-disabled'], 'false');
    await click(button);
    assert.deepEqual(events.filter(([name]) => name === 'POST').map(event => event[2]), [
        {action: 'sync_code', name: 'repo', sourceId},
    ]);
});
