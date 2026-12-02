import test from 'node:test';
import assert from 'node:assert/strict';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {Element, elements} from '../helpers/marketplaceDom.js';
import {
    AGENT_ACTIONS, agentActionState, agentGroupKey, agentInstances, rowReason,
} from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceAgentModel.js';
import {activateMarketplaceAgent} from '../../services/infrastructure/marketplaceActivation.mjs';

const available = {available: true};
const unavailable = (code, message) => ({available: false, reason: {code, message}});
const permissions = {canManage: true, canRestart: true, canReinstall: true, production: false};
const instance = (alias, extra = {}) => ({alias, status: 'running', running: true, restart: available, reinstall: available, ...extra});
const agent = (ref, extra = {}) => {
    const [repo, name] = ref.split('/');
    return {ref, repo, name, active: true, status: 'running', running: true, instances: [instance('')], restart: available, reinstall: available, ...extra};
};
const disabledAgent = ref => agent(ref, {
    active: false, status: 'disabled', running: false, instances: [],
    restart: unavailable('not_enabled', 'This agent is not enabled.'),
    reinstall: unavailable('not_enabled', 'This agent is not enabled.'),
});

async function createModal(t, agents, overrides = {}) {
    const originalDocument = globalThis.document;
    globalThis.document = {createElement: tag => new Element(tag), activeElement: null};
    const {MarketplaceModal} = await loadMarketplaceModal();
    const modal = new MarketplaceModal({querySelector() {}}, () => {});
    modal.repositoriesEl = new Element('div');
    modal.agentsEl = new Element('div');
    modal.scheduleAgentStatusRefresh = () => {};
    modal.state.marketplace = {repositories: [{name: 'repo', kind: 'agents', installed: true}], agents, permissions: {...permissions, ...overrides}};
    t.after(() => {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    });
    modal.renderState();
    return modal;
}

const rowOf = (modal, ref) => elements(modal.agentsEl).find(item => item.dataset.marketplaceAgentRef === ref);
const buttonsIn = root => elements(root).filter(item => item.dataset.agentAction);
const buttonOf = (root, action, alias = '') => buttonsIn(root).find(item => item.dataset.agentAction === action && item.dataset.agentAlias === alias);
const noteOf = row => elements(row).find(item => item.className.startsWith('marketplace-agent-note'));
const noteText = note => note.children.map(child => child.textContent).join(' ');
const click = (modal, element, selector) => modal.handleAgentClick({target: {closest: value => (value === selector ? element : null)}});

test('agents are grouped by their runtime state', () => {
    assert.equal(agentGroupKey(agent('repo/a')), 'running');
    assert.equal(agentGroupKey(agent('repo/a', {status: 'starting', running: false})), 'running');
    for (const status of ['stopped', 'failed', 'paused', 'unknown']) {
        assert.equal(agentGroupKey(agent('repo/a', {status, running: false})), 'stopped', status);
    }
    assert.equal(agentGroupKey(disabledAgent('repo/a')), 'available');
});

test('an action is available only when the permission, the environment and the instance allow it', () => {
    const target = agent('repo/a');
    const single = agentInstances(target)[0];
    for (const action of Object.keys(AGENT_ACTIONS)) {
        assert.equal(agentActionState(action, target, single, permissions).available, true, action);
    }
    const code = (...args) => agentActionState(...args).code;
    assert.equal(code('restart_agent', target, single, {...permissions, production: true, canRestart: false}), 'disabled_in_production');
    assert.equal(code('restart_agent', target, single, {...permissions, canRestart: false}), 'not_permitted');
    assert.equal(code('reinstall_agent', target, single, {...permissions, canRestart: false}), '', 'the two permissions are separate');
    assert.equal(code('restart_agent', disabledAgent('repo/a'), null, permissions), 'not_enabled');
    assert.equal(code('restart_agent', target, instance('', {restart: unavailable('agent_source_unavailable', 'No manifest.')}), permissions), 'agent_source_unavailable');
    assert.equal(code('restart_agent', agent('repo/a', {restart: undefined}), {...single, restart: undefined}, permissions), 'not_supported',
        'an older Ploinky that only sends the permission offers nothing');
    const pending = agentActionState('restart_agent', target, instance('', {pendingAction: 'reinstall_agent'}), permissions);
    assert.deepEqual([pending.available, pending.pending, pending.code], [false, false, 'action_pending']);
    assert.match(pending.reason, /reinstall of this agent is already in progress/);
    assert.equal(agentActionState('reinstall_agent', target, instance('', {pendingAction: 'reinstall_agent'}), permissions).pending, true);
    assert.equal(agentActionState('drop_agent', target, single, permissions).available, false);
});

test('a row repeats only the reasons the page does not state elsewhere', () => {
    const state = (code, reason) => ({available: false, code, reason});
    assert.equal(rowReason([state('disabled_in_production', 'a'), state('not_enabled', 'b'), state('action_pending', 'c')]), '');
    assert.equal(rowReason([state('agent_source_unavailable', 'No manifest.'), state('agent_source_unavailable', 'No manifest.')]), 'No manifest.');
});

test('Restart and Reinstall send the exact agent, and an alias only when it identifies the instance', async (t) => {
    const modal = await createModal(t, [agent('repo/plain'), agent('repo/named', {instances: [instance('blue')]})]);
    const requests = [];
    modal.requestMarketplace = async (body) => { requests.push(body); return modal.state.marketplace; };
    for (const ref of ['repo/plain', 'repo/named']) {
        for (const button of buttonsIn(rowOf(modal, ref))) await click(modal, button, '[data-agent-action]');
    }
    assert.deepEqual(requests, [
        {action: 'restart_agent', agentRef: 'repo/plain'},
        {action: 'reinstall_agent', agentRef: 'repo/plain'},
        {action: 'restart_agent', agentRef: 'repo/named', alias: 'blue'},
        {action: 'reinstall_agent', agentRef: 'repo/named', alias: 'blue'},
    ]);
    assert.equal(noteText(noteOf(rowOf(modal, 'repo/plain'))), 'Reinstalled.');
    assert.equal(elements(rowOf(modal, 'repo/named')).find(item => item.className === 'marketplace-agent-alias').textContent, 'as blue');
});

test('an agent with several instances offers the actions on each instance and not on its row', async (t) => {
    const modal = await createModal(t, [agent('repo/multi', {instances: [instance(''), instance('eu', {status: 'stopped', running: false})]})]);
    const row = rowOf(modal, 'repo/multi');
    assert.equal(elements(row).find(item => item.className === 'marketplace-agent-actions').hidden, true);
    const lines = elements(row).filter(item => item.className === 'marketplace-agent-instance');
    assert.deepEqual(lines.map(line => line.dataset.agentInstanceAlias), ['', 'eu']);
    assert.deepEqual(lines.map(line => elements(line).find(item => item.className.startsWith('marketplace-instance-status')).textContent), ['Running', 'Stopped']);
    const requests = [];
    modal.requestMarketplace = async (body) => { requests.push(body); return modal.state.marketplace; };
    await click(modal, buttonOf(lines[1], 'restart_agent', 'eu'), '[data-agent-action]');
    assert.deepEqual(requests, [{action: 'restart_agent', agentRef: 'repo/multi', alias: 'eu'}]);
    assert.equal(noteText(noteOf(lines[1])), 'Restarted.');
    assert.equal(noteOf(lines[0]).hidden, true);

    const merged = structuredClone(modal.state.marketplace);
    merged.agents[0].instances = [instance('')];
    modal.applyMarketplaceSnapshot(merged);
    assert.equal(rowOf(modal, 'repo/multi'), row, 'losing an instance keeps the row');
    assert.equal(elements(row).filter(item => item.className === 'marketplace-agent-instance').length, 0);
    assert.equal(elements(row).find(item => item.className === 'marketplace-agent-actions').hidden, false);
});

test('a pending action blocks repeated and other requests, reports acceptance apart from completion, and refreshes the state', async (t) => {
    const modal = await createModal(t, [agent('repo/a'), agent('repo/b')]);
    const requests = [];
    let finish;
    let accept;
    modal.requestMarketplace = (body, options) => {
        requests.push(body);
        accept = options.onAccepted;
        return new Promise(resolve => { finish = resolve; });
    };
    const row = rowOf(modal, 'repo/a');
    const restart = buttonOf(row, 'restart_agent');
    const running = click(modal, restart, '[data-agent-action]');
    assert.equal(restart.textContent, 'Restarting…');
    assert.equal(restart['aria-busy'], 'true');
    assert.equal(noteText(noteOf(row)), 'Sending the restart request…');
    await click(modal, restart, '[data-agent-action]');
    await click(modal, buttonOf(rowOf(modal, 'repo/b'), 'reinstall_agent'), '[data-agent-action]');
    await click(modal, elements(rowOf(modal, 'repo/b')).find(item => item.dataset.agentRef), '[data-agent-ref]');
    assert.equal(requests.length, 1);
    for (const button of [restart, buttonOf(row, 'reinstall_agent'), buttonOf(rowOf(modal, 'repo/b'), 'restart_agent')]) {
        assert.equal(button['aria-disabled'], 'true');
        assert.notEqual(button.disabled, true);
    }
    accept();
    assert.equal(noteText(noteOf(row)), 'Restart accepted. Waiting for Ploinky to finish…');
    const after = structuredClone(modal.state.marketplace);
    Object.assign(after.agents[0], {status: 'starting', running: false});
    finish(after);
    await running;
    assert.equal(noteText(noteOf(row)), 'Restarted.');
    assert.equal(elements(row).find(item => item.className.startsWith('marketplace-agent-status')).textContent, 'Starting up');
    assert.equal(restart.textContent, 'Restart');
    assert.equal(restart['aria-disabled'], 'false');
    assert.equal(rowOf(modal, 'repo/a'), row);
});

test('a failed action stays on its row until dismissed and the state is still read again', async (t) => {
    const modal = await createModal(t, [agent('repo/a')]);
    modal.requestMarketplace = async () => { throw new Error('Reinstall stopped at readiness: Error: not ready.'); };
    let reads = 0;
    modal.fetchMarketplaceHalf = async () => {
        reads += 1;
        const agents = structuredClone(modal.state.marketplace.agents);
        Object.assign(agents[0], {status: 'failed', running: false});
        return {agents};
    };
    modal.state.collapsedGroups = {stopped: true};
    const row = rowOf(modal, 'repo/a');
    await click(modal, buttonOf(row, 'reinstall_agent'), '[data-agent-action]');
    assert.equal(reads, 1);
    const note = noteOf(row);
    assert.equal(note.className, 'marketplace-agent-note error');
    assert.equal(note.role, 'alert');
    assert.match(noteText(note), /not ready/);
    assert.equal(modal.state.collapsedGroups.stopped, false, 'the group that now holds the failed row is open');
    modal.applyMarketplaceSnapshot(structuredClone(modal.state.marketplace));
    assert.match(noteText(noteOf(row)), /not ready/, 'a refresh keeps the failure');
    const dismiss = elements(note).find(item => item.dataset.dismissNote);
    await click(modal, dismiss, '[data-dismiss-note]');
    assert.equal(noteOf(row).hidden, true);
});

test('an unavailable action explains itself and sends nothing', async (t) => {
    const modal = await createModal(t, [disabledAgent('repo/off')]);
    modal.requestMarketplace = () => assert.fail('an unavailable action must not be sent');
    const row = rowOf(modal, 'repo/off');
    const restart = buttonOf(row, 'restart_agent');
    assert.equal(restart['aria-disabled'], 'true');
    assert.equal(restart.title, 'This agent is not enabled.');
    await click(modal, restart, '[data-agent-action]');
    assert.equal(noteText(noteOf(row)), 'This agent is not enabled.');
});

test('production and viewers without management get no usable action', async (t) => {
    const production = await createModal(t, [agent('repo/a')], {canRestart: false, canReinstall: false, production: true});
    production.requestMarketplace = () => assert.fail('production must not send the action');
    for (const button of buttonsIn(rowOf(production, 'repo/a'))) {
        assert.equal(button['aria-disabled'], 'true');
        assert.match(button.title, /off in production/);
        await click(production, button, '[data-agent-action]');
    }
    const viewer = await createModal(t, [agent('repo/a')], {canManage: false, canRestart: false, canReinstall: false});
    assert.deepEqual(buttonsIn(rowOf(viewer, 'repo/a')), [], 'the buttons follow the visibility of Enable and Disable');
});

const operationId = '11111111-1111-4111-8111-111111111111';
const options = {pollIntervalMs: 1, requestTimeoutMs: 100, observationTimeoutMs: 500, proofFetcher: async () => ({header: 'x-proof', csrfToken: 'proof'})};
function useFetch(t, implementation) {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => { calls.push({url, ...init}); return implementation(url, init, calls.length); };
    t.after(() => { globalThis.fetch = original; });
    return calls;
}

for (const action of ['restart_agent', 'reinstall_agent']) {
    const body = {action, agentRef: 'repo/worker', alias: 'blue'};
    const receipt = (state, extra = {}) => ({ok: true, action, operation: {id: operationId, action, agentRef: 'repo/worker', alias: 'blue', state, ...extra}});

    test(`${action} is accepted once, observed and completed by its own receipt`, async (t) => {
        const accepted = [];
        let polls = 0;
        const calls = useFetch(t, (_url, init) => (init.method === 'POST'
            ? Response.json(receipt('pending'), {status: 202})
            : Response.json(receipt(++polls < 2 ? 'pending' : 'succeeded'))));
        const result = await activateMarketplaceAgent(body, {...options, onAccepted: operation => accepted.push([operation.action, operation.state])});
        assert.equal(result.operation.state, 'succeeded');
        assert.deepEqual(accepted, [[action, 'pending']]);
        assert.equal(calls.filter(call => call.method === 'POST').length, 1);
        assert.equal(calls[0].headers.Prefer, 'respond-async');
        assert.deepEqual(JSON.parse(calls[0].body), body);
    });

    test(`${action} refuses a receipt for another action, agent or instance`, async (t) => {
        const other = action === 'restart_agent' ? 'reinstall_agent' : 'restart_agent';
        for (const wrong of [{action: other}, {agentRef: 'repo/other'}, {alias: ''}]) {
            let posts = 0;
            const calls = useFetch(t, () => { posts += 1; return Response.json(receipt('pending', wrong), {status: 202}); });
            await assert.rejects(activateMarketplaceAgent(body, options), /Invalid Marketplace activation receipt/);
            assert.equal(posts, 1);
            assert.equal(calls.length, 1);
        }
    });

    test(`${action} reports a failure, a lost receipt and a refusal without sending again`, async (t) => {
        const cases = [
            [() => Response.json(receipt('failed', {error: {message: 'Stopped at readiness.'}})), /Stopped at readiness/],
            [() => Response.json({ok: false, error: 'operation_not_found'}, {status: 404}), /outcome is unknown/],
        ];
        for (const [reply, expected] of cases) {
            const calls = useFetch(t, (_url, init) => (init.method === 'POST' ? Response.json(receipt('pending'), {status: 202}) : reply()));
            await assert.rejects(activateMarketplaceAgent(body, options), expected);
            assert.equal(calls.filter(call => call.method === 'POST').length, 1);
        }
        const refused = useFetch(t, () => Response.json({ok: false, error: 'disabled_in_production'}, {status: 403}));
        await assert.rejects(activateMarketplaceAgent(body, options), /disabled_in_production/);
        assert.equal(refused.length, 1);
    });
}
