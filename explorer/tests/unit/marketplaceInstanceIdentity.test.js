import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {loadMarketplaceModal} from '../helpers/marketplaceModal.js';
import {Element, elements} from '../helpers/marketplaceDom.js';
import * as model from '../../IDE-plugins/marketplace/components/marketplace-modal/marketplaceAgentModel.js';

// Regression tests of the Marketplace review: instance identity (A3), instance states (G1), duplicate
// records (G2), loss of management (G3), the read-only layout (G4), stale notes (G6) and the
// dismissible notice and per-instance Disable (G7).

const css = fs.readFileSync(new URL('../../IDE-plugins/marketplace/components/marketplace-modal/marketplace-modal.css', import.meta.url), 'utf8');
const available = {available: true};
const permissions = {canManage: true, canRestart: true, canReinstall: true, production: false};
const instance = (alias, extra = {}) => ({alias, runMode: 'isolated', runtime: 'podman', status: 'running', running: true, restart: available, reinstall: available, ...extra});
const stopped = (alias, extra = {}) => instance(alias, {status: 'stopped', running: false, ...extra});
const agent = (ref, instances = [instance('')], extra = {}) => {
    const [repo, name] = ref.split('/');
    return {ref, repo, name, active: true, status: 'running', running: true, instances, restart: available, reinstall: available, ...extra};
};
const settingsItem = (extra = {}) => ({key: 'a-settings', label: 'A', available: true, ownerAgent: 'repo/a', sourcePlugin: {}, settingsComponent: 'a-settings', ...extra});

async function createModal(t, agents, overrides = {}, {settings = null} = {}) {
    const originalDocument = globalThis.document;
    const originalAssistOS = globalThis.assistOS;
    globalThis.document = {createElement: tag => new Element(tag), activeElement: null};
    globalThis.assistOS = {UI: {createElement: () => ({})}};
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
    modal.state.marketplace = {repositories: [{name: 'repo', kind: 'agents', installed: true}], agents, permissions: {...permissions, ...overrides}};
    if (settings) Object.assign(modal.state, {agentSettingsDataLoaded: true, agentSettingsItems: [settings]});
    t.after(() => {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
        if (originalAssistOS === undefined) delete globalThis.assistOS;
        else globalThis.assistOS = originalAssistOS;
        delete globalThis.__marketplaceResolveSettingsUrl;
    });
    modal.renderState();
    return modal;
}

const rowOf = (modal, ref) => elements(modal.agentsEl).find(item => item.dataset.marketplaceAgentRef === ref);
const buttonsIn = root => elements(root).filter(item => item.dataset.agentAction);
const buttonOf = (root, action, alias = '') => buttonsIn(root).find(item => item.dataset.agentAction === action && item.dataset.agentAlias === alias);
const toggleOf = row => elements(row).find(item => item.dataset.agentRef);
const disableOf = line => elements(line).find(item => 'agentDisable' in item.dataset);
const linesOf = row => elements(row).filter(item => item.className === 'marketplace-agent-instance');
const noteOf = root => elements(root).find(item => item.className.startsWith('marketplace-agent-note'));
const noteText = note => note.children.map(child => child.textContent).join(' ');
const allText = root => elements(root).map(item => item.textContent).join(' ');
const click = (modal, element, selector) => modal.handleAgentClick({target: {closest: value => (value === selector ? element : null)}});
const active = () => globalThis.document.activeElement;
const withInstances = (modal, instances, extra = {}) => {
    const marketplace = structuredClone(modal.state.marketplace);
    Object.assign(marketplace.agents[0], {instances}, extra);
    return marketplace;
};
const record = (modal) => {
    const requests = [];
    modal.requestMarketplace = async (body) => { requests.push(body); return modal.state.marketplace; };
    modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
    return requests;
};

// A3 ------------------------------------------------------------------------------------------------

test('A3: a poll that replaces the alias of the only instance reapplies the active filter', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue')])]);
    modal.state.agentSearchInput = modal.state.agentSearchQuery = 'blue';
    modal.renderState();
    assert.ok(rowOf(modal, 'repo/a'));
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('green')]));
    assert.equal(rowOf(modal, 'repo/a'), undefined, 'the row no longer matches the search');
    assert.deepEqual(buttonsIn(modal.agentsEl), [], 'no button of the stale match is left to target green');
});

for (const [label, before, after] of [
    ['alias', instance('blue'), instance('green')],
    ['alias and container', instance('blue', {containerName: 'c1'}), instance('green', {containerName: 'c2'})],
]) {
    test(`A3: a changed ${label} of the only instance gives Restart, Reinstall and Disable new elements, and a stale press sends nothing`, async (t) => {
        const modal = await createModal(t, [agent('repo/a', [before])]);
        const requests = record(modal);
        const row = rowOf(modal, 'repo/a');
        const old = {restart: buttonOf(row, 'restart_agent', before.alias), reinstall: buttonOf(row, 'reinstall_agent', before.alias), disable: toggleOf(row)};
        modal.applyMarketplaceSnapshot(withInstances(modal, [after]));
        assert.equal(rowOf(modal, 'repo/a'), row, 'the row stays');
        const fresh = {restart: buttonOf(row, 'restart_agent', after.alias), reinstall: buttonOf(row, 'reinstall_agent', after.alias), disable: toggleOf(row)};
        for (const name of Object.keys(old)) {
            assert.notEqual(fresh[name], old[name], `${name} is a new element`);
            assert.equal(old[name].parentNode, null, `${name} of the old identity is gone`);
        }
        for (const [name, selector] of [['restart', '[data-agent-action]'], ['reinstall', '[data-agent-action]'], ['disable', '[data-agent-ref]']]) {
            await click(modal, old[name], selector);
        }
        assert.deepEqual(requests, [], 'a press on the old element sends nothing');
        assert.match(noteText(noteOf(row)), /changed/i, 'and says why');
        assert.equal(noteOf(row).className, 'marketplace-agent-note info');
        await click(modal, fresh.restart, '[data-agent-action]');
        assert.deepEqual(requests, [{action: 'restart_agent', agentRef: 'repo/a', alias: after.alias}]);
    });
}

test('A3: a handler verifies the instance of the element it was built for, even on the same element', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'})])]);
    const requests = record(modal);
    const button = buttonOf(rowOf(modal, 'repo/a'), 'restart_agent', 'blue');
    modal.state.marketplace = withInstances(modal, [instance('green', {containerName: 'c1'})]);
    await click(modal, button, '[data-agent-action]');
    assert.deepEqual(requests, []);
});

test('a disabled poll between two instances does not let the focused Disable reach the second', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'})])]);
    const requests = record(modal);
    const row = rowOf(modal, 'repo/a');
    const old = toggleOf(row);
    old.focus();
    modal.applyMarketplaceSnapshot(withInstances(modal, [], {active: false, status: 'disabled', running: false}));
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('green', {containerName: 'c2'})], {active: true, status: 'running', running: true}));
    assert.notEqual(toggleOf(row), old, 'green has its own Disable');
    assert.equal(active().className, 'marketplace-agent-name');
    await click(modal, old, '[data-agent-ref]');
    assert.deepEqual(requests, []);
});

test('the focus follows its instance between the row and an instance line', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue')])]);
    const row = rowOf(modal, 'repo/a');
    buttonOf(row, 'restart_agent', 'blue').focus();
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue'), instance('green')]));
    const line = () => linesOf(row).find(item => item.dataset.agentInstanceAlias === 'blue');
    assert.equal(active(), buttonOf(line(), 'restart_agent', 'blue'), 'to the Restart of its own line');
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue')]));
    const back = active();
    assert.equal(back.dataset.agentAction, 'restart_agent', 'and back to the Restart of the row');
    assert.equal(back.dataset.agentAlias, 'blue');
    assert.equal(row.querySelector('.marketplace-agent-actions').contains(back), true);
});

test('dismissing a note of the default instance returns the focus to its line', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance(''), instance('green')])]);
    const row = rowOf(modal, 'repo/a');
    const [line] = linesOf(row);
    modal.setAgentNote('repo/a', line.dataset.agentInstanceKey, 'error', 'Restart failed.');
    const dismiss = noteOf(line).querySelector('[data-dismiss-note]');
    dismiss.focus();
    await click(modal, dismiss, '[data-dismiss-note]');
    assert.equal(line.contains(active()), true);
    assert.equal(active().dataset.agentAction, 'restart_agent');
});

test('the outcome of a disabled duplicate names the record that left', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('', {containerName: 'c1'}), instance('', {containerName: 'c2'})])]);
    const row = rowOf(modal, 'repo/a');
    modal.requestMarketplace = async () => withInstances(modal, [instance('', {containerName: 'c1'})]);
    await click(modal, disableOf(linesOf(row)[1]), '[data-agent-disable]');
    assert.equal(noteText(noteOf(row)), 'Default instance (c2): Disabled.');
});

test('a reinstalled instance is the same one: its container changes, its controls, focus and outcome stay', async (t) => {
    for (const others of [[], [instance('green', {containerName: 'g1'})]]) {
        const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'}), ...others])]);
        const row = rowOf(modal, 'repo/a');
        const scope = () => (others.length ? linesOf(row).find(line => line.dataset.agentInstanceAlias === 'blue') : row);
        const line = scope();
        const reinstall = buttonOf(line, 'reinstall_agent', 'blue');
        reinstall.focus();
        const requests = [];
        modal.requestMarketplace = async (body) => { requests.push(body); return withInstances(modal, [instance('blue', {containerName: 'c1__candidate_2'}), ...others]); };
        await click(modal, reinstall, '[data-agent-action]');
        assert.equal(scope(), line);
        assert.equal(buttonOf(line, 'reinstall_agent', 'blue'), reinstall, 'the button stays');
        assert.equal(active(), reinstall, 'and keeps the focus');
        assert.equal(noteText(noteOf(line)), 'Reinstalled.');
        await click(modal, others.length ? disableOf(line) : toggleOf(row), others.length ? '[data-agent-disable]' : '[data-agent-ref]');
        assert.deepEqual(requests.at(-1), {action: 'disable_agent', agentRef: 'repo/a', instance: 'c1__candidate_2'}, 'Disable names the container of now');
    }
});

test('A3: focus never moves to a button of a substituted instance', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue')])]);
    const row = rowOf(modal, 'repo/a');
    buttonOf(row, 'restart_agent', 'blue').focus();
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('green')]));
    assert.ok(active(), 'the focus is not lost');
    assert.equal(active().dataset.agentAction, undefined);
    assert.equal(active().dataset.agentRef, undefined);
    assert.equal(active().className, 'marketplace-agent-name', 'it rests on the row identity');
    assert.equal(active().tabindex, '-1');

    const several = await createModal(t, [agent('repo/a', [instance('blue'), instance('green')])]);
    const lines = linesOf(rowOf(several, 'repo/a'));
    buttonOf(lines[1], 'restart_agent', 'green').focus();
    several.applyMarketplaceSnapshot(withInstances(several, [instance('blue'), instance('amber')]));
    assert.equal(active().dataset.agentAction, undefined, 'green is gone, amber is another instance');
    assert.equal(active().tabindex, '-1');
    buttonOf(linesOf(rowOf(several, 'repo/a'))[0], 'restart_agent', 'blue').focus();
    several.applyMarketplaceSnapshot(withInstances(several, [instance('blue'), instance('purple')]));
    assert.equal(active(), buttonOf(linesOf(rowOf(several, 'repo/a'))[0], 'restart_agent', 'blue'), 'the same instance keeps its control');
});

test('A3: a rebuilt row gives the focus back to the same action of the same instance', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'})], {about: 'one'})]);
    const old = buttonOf(rowOf(modal, 'repo/a'), 'restart_agent', 'blue');
    old.focus();
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue', {containerName: 'c1'})], {about: 'two'}));
    const fresh = buttonOf(rowOf(modal, 'repo/a'), 'restart_agent', 'blue');
    assert.notEqual(fresh, old);
    assert.equal(active(), fresh);

    toggleOf(rowOf(modal, 'repo/a')).focus();
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('green', {containerName: 'c2'})], {about: 'three'}));
    assert.equal(active().dataset.agentAction, undefined, 'another instance is not given the focus');
    assert.equal(active().dataset.agentRef, undefined);
    assert.ok(active());
});

// G1 ------------------------------------------------------------------------------------------------

test('G1: the parent badge and group follow the states of the instances', () => {
    const cases = [
        [[stopped('a'), instance('b')], 'running', '1 of 2 running', 'running'],
        [[instance('a'), stopped('b')], 'running', '1 of 2 running', 'running'],
        [[stopped('a'), stopped('b')], 'stopped', 'Stopped', 'stopped'],
        [[instance('a', {status: 'failed', running: false}), instance('b', {status: 'starting', running: false})], 'starting', 'Starting up', 'running'],
        [[instance('a', {status: 'failed', running: false}), stopped('b')], 'failed', 'Failed', 'stopped'],
        [[instance('a', {status: 'paused', running: false}), stopped('b')], 'paused', 'Paused', 'stopped'],
        [[instance('a'), instance('b')], 'running', 'Running', 'running'],
        [[stopped('a'), instance('b', {status: 'starting', running: false}), instance('c')], 'running', '1 of 3 running', 'running'],
    ];
    for (const [instances, status, label, group] of cases) {
        const target = agent('repo/a', instances, {status: 'stopped', running: false});
        const presentation = model.agentStatusPresentation(target);
        assert.deepEqual([presentation.status, presentation.label, model.agentGroupKey(target)], [status, label, group], JSON.stringify(instances.map(item => item.status)));
    }
    assert.equal(model.agentStatusPresentation({active: true, status: 'starting', running: false}).label, 'Starting up', 'an older Ploinky has no instances');
    assert.equal(model.agentStatusPresentation(agent('repo/a', [], {status: 'failed', running: false})).label, 'Failed');
});

test('G1: the row badge says how many instances run', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [stopped('a'), instance('b')], {status: 'stopped', running: false})]);
    const badge = rowOf(modal, 'repo/a').querySelector('.marketplace-agent-status');
    assert.equal(badge.textContent, '1 of 2 running');
    assert.match(badge['aria-label'], /1 of 2 running/);
    assert.equal(modal.agentGroupEls.get('running').querySelector('.marketplace-group-rows').children.length, 1, 'it stands in the Running group');
});

test('G1: Configure needs the instance that serves the agent route to run', async (t) => {
    const cases = [
        [[stopped(''), instance('b')], false, /default instance/],
        [[stopped('a'), instance('b')], true, null],
        [[instance(''), stopped('b')], true, null],
        [[instance('', {status: 'starting', running: false})], false, /default instance/],
        [[instance('a', {status: 'failed', running: false}), instance('b', {status: 'starting', running: false})], false, /instance/],
    ];
    for (const [instances, operational, title] of cases) {
        const modal = await createModal(t, [agent('repo/a', instances, {status: 'running', running: true})], {}, {settings: settingsItem()});
        const configure = rowOf(modal, 'repo/a').querySelector('[data-agent-settings-key]');
        const label = instances.map(item => `${item.alias || '(default)'}:${item.status}`).join();
        assert.equal(configure.dataset.agentOperational, String(operational), label);
        assert.equal(configure.disabled, !operational, label);
        if (title) assert.match(configure.title, title, label);
        else assert.equal(configure.title, undefined, label);
    }
    const older = await createModal(t, [agent('repo/a', [], {status: 'running', running: true})], {}, {settings: settingsItem()});
    assert.equal(rowOf(older, 'repo/a').querySelector('[data-agent-settings-key]').dataset.agentOperational, 'true', 'parent fields without instances');
});

// G2 ------------------------------------------------------------------------------------------------

test('G2: duplicate records stay visible, distinguishable and stable across polls', async (t) => {
    for (const records of [
        [instance('', {containerName: 'c1'}), stopped('', {containerName: 'c2'})],
        [instance(''), stopped('')],
    ]) {
        const modal = await createModal(t, [agent('repo/a', records)]);
        const row = rowOf(modal, 'repo/a');
        const first = linesOf(row);
        assert.equal(first.length, 2);
        assert.notEqual(first[0], first[1]);
        assert.notEqual(allText(first[0]), allText(first[1]), 'something tells the two apart');
        if (records[0].containerName) {
            assert.match(allText(first[0]), /c1/);
            assert.doesNotMatch(allText(first[0]), /c2/);
            assert.match(allText(first[1]), /c2/);
        }
        for (let poll = 0; poll < 3; poll += 1) {
            modal.applyMarketplaceSnapshot(structuredClone(modal.state.marketplace));
            const lines = linesOf(row);
            assert.deepEqual(lines, first, `poll ${poll}`);
        }
        const requests = record(modal);
        modal.requestMarketplace = async () => { throw new Error('Several instances; name one.'); };
        await click(modal, buttonOf(first[1], 'restart_agent', ''), '[data-agent-action]');
        modal.applyMarketplaceSnapshot(structuredClone(modal.state.marketplace));
        assert.equal(noteOf(first[0]).hidden, true, 'the refusal belongs to the second record only');
        assert.match(noteText(noteOf(first[1])), /name one/);
        assert.equal(noteOf(row).hidden, true);
        await click(modal, elements(noteOf(first[1])).find(item => item.dataset.dismissNote), '[data-dismiss-note]');
        assert.equal(noteOf(first[1]).hidden, true);
        assert.deepEqual(requests, []);
    }
});

test('G2: the container name is shown only for duplicates', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'}), instance('green', {containerName: 'c2'})])]);
    const lines = linesOf(rowOf(modal, 'repo/a'));
    for (const line of lines) assert.doesNotMatch(allText(line), /\bc[12]\b/);
});

// G3 ------------------------------------------------------------------------------------------------

for (const kind of ['component', 'iframe']) {
    for (const loss of ['poll 401', 'poll 403', 'mutation 403', 'snapshot']) {
        test(`G3: ${loss} closes and unmounts the ${kind} settings and explains it in the list`, async (t) => {
            globalThis.__marketplaceResolveSettingsUrl = () => '/settings/a';
            const item = kind === 'iframe' ? settingsItem({settingsComponent: undefined, settingsUrl: '/settings/a'}) : settingsItem();
            const modal = await createModal(t, [agent('repo/a')], {}, {settings: item});
            const requests = record(modal);
            const row = rowOf(modal, 'repo/a');
            const restart = buttonOf(row, 'restart_agent');
            await modal.openAgentSettings('a-settings', row.querySelector('[data-agent-settings-key]'));
            assert.equal(modal.detailsViewEl.hidden, false);
            const [content] = modal.detailsBodyEl.children;
            assert.equal(content.tagName, kind === 'iframe' ? 'iframe' : 'dialog');
            const denied = status => Object.assign(new Error('Administrator access is required.'), {status});
            if (loss.startsWith('poll')) {
                modal.fetchMarketplaceHalf = async () => { throw denied(Number(loss.slice(-3))); };
                await modal.refreshAgentStatuses();
            } else if (loss === 'mutation 403') {
                modal.requestMarketplace = async () => { throw denied(403); };
                modal.fetchMarketplaceHalf = async () => { throw denied(403); };
                await click(modal, restart, '[data-agent-action]');
            } else {
                const snapshot = structuredClone(modal.state.marketplace);
                snapshot.permissions = {...snapshot.permissions, canManage: false};
                modal.applyMarketplaceSnapshot(snapshot);
            }
            assert.deepEqual([modal.detailsViewEl.hidden, Boolean(modal.listViewEl.hidden)], [true, false]);
            assert.equal(modal.detailsBodyEl.children.length, 0, 'the settings are unmounted');
            assert.equal(content.parentNode, null);
            assert.equal(modal.state.statusType, 'error');
            assert.match(allText(modal.statusEl), loss === 'snapshot' ? /access/i : /Administrator access is required/);
            assert.ok(active(), 'the focus is somewhere');
            assert.ok(modal.listViewEl.contains(active()), 'in the visible list view');
            assert.equal(modal.canManageMarketplace(), false);
            assert.equal(requests.length, 0);
        });
    }
}

test('G3: Back resolves the current Configure button of the same agent, or a safe fallback', async (t) => {
    globalThis.__marketplaceResolveSettingsUrl = () => '/settings/a';
    const modal = await createModal(t, [agent('repo/a', [instance('')], {about: 'one'})], {}, {settings: settingsItem()});
    const configure = () => rowOf(modal, 'repo/a')?.querySelector('[data-agent-settings-key]');
    const opener = configure();
    await modal.openAgentSettings('a-settings', opener);
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('')], {about: 'two'}));
    assert.notEqual(configure(), opener, 'the row was rebuilt behind the settings');
    modal.closeAgentSettings();
    assert.equal(active(), configure(), 'the current Configure button, not the stale one');

    await modal.openAgentSettings('a-settings', configure());
    modal.applyMarketplaceSnapshot(withInstances(modal, [stopped('')], {status: 'stopped', running: false}));
    modal.closeAgentSettings();
    assert.equal(configure().disabled, true);
    assert.equal(active().className, 'marketplace-agent-name', 'a disabled Configure is not given the focus');

    await modal.openAgentSettings('a-settings', configure()).catch(() => {});
    modal.state.marketplace = {...modal.state.marketplace, agents: []};
    modal.detailsViewEl.hidden = false;
    modal.listViewEl.hidden = true;
    modal.settingsOpenerKey = 'a-settings';
    modal.renderState();
    modal.closeAgentSettings();
    assert.ok(active(), 'a safe fallback');
    assert.ok(modal.listViewEl.contains(active()));
});

test('G3: permission lost while the settings load closes nothing that was not shown', async (t) => {
    const modal = await createModal(t, [agent('repo/a')], {}, {settings: settingsItem()});
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    modal.createSettingsComponent = async () => { await gate; return new Element('dialog'); };
    const opening = modal.openAgentSettings('a-settings', rowOf(modal, 'repo/a').querySelector('[data-agent-settings-key]'));
    const snapshot = structuredClone(modal.state.marketplace);
    snapshot.permissions = {...snapshot.permissions, canManage: false};
    modal.applyMarketplaceSnapshot(snapshot);
    release();
    await opening;
    assert.deepEqual([modal.detailsViewEl.hidden, Boolean(modal.listViewEl.hidden)], [true, false]);
    assert.equal(modal.detailsBodyEl.children.length, 0);
});

// G4 ------------------------------------------------------------------------------------------------

const cssBlock = (header) => {
    const start = css.indexOf(header);
    assert.notEqual(start, -1, header);
    let depth = 0;
    for (let index = css.indexOf('{', start); index < css.length; index += 1) {
        if (css[index] === '{') depth += 1;
        if (css[index] === '}' && --depth === 0) return css.slice(start, index + 1);
    }
    return '';
};

test('G4: the list carries the permission and the read-only layout drops the administrator columns', async (t) => {
    const viewer = await createModal(t, [agent('repo/a', [instance('a'), instance('b')])], {canManage: false});
    assert.equal(viewer.agentsEl.dataset.canManage, 'false');
    const manager = await createModal(t, [agent('repo/a')]);
    assert.equal(manager.agentsEl.dataset.canManage, 'true');
    viewer.applyMarketplaceSnapshot({...viewer.state.marketplace, permissions: {canManage: true}});
    assert.equal(viewer.agentsEl.dataset.canManage, 'true', 'a permission change updates it');

    assert.doesNotMatch(css, /:has\(/);
    const readOnly = '[data-can-manage="false"]';
    assert.match(css, new RegExp(`${readOnly.replace(/[[\]"]/g, '\\$&')}[^{]*\\.marketplace-agent-row[^{]*\\{[^}]*grid-template-columns`));
    assert.match(css, new RegExp(`${readOnly.replace(/[[\]"]/g, '\\$&')}[^{]*\\.marketplace-agent-instance[^{]*\\{[^}]*grid-template-columns`));
    for (const header of ['@container marketplace (max-width: 1020px)', '@container marketplace (max-width: 760px)']) {
        const block = cssBlock(header);
        assert.ok(block.includes(readOnly), `${header} has a read-only rule`);
        assert.match(block, new RegExp(`${readOnly.replace(/[[\]"]/g, '\\$&')}[^{]*\\.marketplace-agent-instance`));
    }
    assert.match(cssBlock('marketplace-modal .marketplace-agent-row {'), /grid-template-columns: minmax\(0, 1fr\) 92px auto;/);
    assert.match(cssBlock('marketplace-modal .marketplace-agent-instance {'), /grid-template-columns: minmax\(0, 1fr\) 92px auto;/);
    assert.match(cssBlock('marketplace-modal .marketplace-agent-actions {'), /grid-template-columns: var\(--marketplace-action-columns\);/);
    assert.match(cssBlock('marketplace-modal .marketplace-agent-instance .marketplace-agent-actions {'), /grid-template-columns: var\(--marketplace-action-columns\) 84px;/);
});

// G6 ------------------------------------------------------------------------------------------------

test('G6: the error of an instance that left never shows against another instance', async (t) => {
    for (const remaining of [[instance('green')], [instance('green'), instance('amber')]]) {
        const modal = await createModal(t, [agent('repo/a', [instance('blue'), instance('green'), instance('amber')])]);
        modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
        modal.requestMarketplace = async () => { throw new Error('Restart of blue stopped at readiness.'); };
        const row = rowOf(modal, 'repo/a');
        await click(modal, buttonOf(linesOf(row)[0], 'restart_agent', 'blue'), '[data-agent-action]');
        assert.match(noteText(noteOf(linesOf(row)[0])), /stopped at readiness/);
        modal.applyMarketplaceSnapshot(withInstances(modal, remaining));
        assert.equal(Object.values(modal.state.agentNotes).length, 0, 'the note of the removed instance is pruned');
        assert.equal(noteOf(row).hidden, true, 'the row does not promote it');
        for (const line of linesOf(row)) assert.equal(noteOf(line).hidden, true);

        modal.requestMarketplace = async () => modal.state.marketplace;
        const green = remaining.length > 1 ? buttonOf(linesOf(row)[0], 'restart_agent', 'green') : buttonOf(row, 'restart_agent', 'green');
        await click(modal, green, '[data-agent-action]');
        assert.doesNotMatch(allText(row), /stopped at readiness/);
        assert.deepEqual(Object.values(modal.state.agentNotes).map(note => note.type), ['success']);
    }
});

test('G6: disabling the instance that failed removes its error', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'}), instance('green', {containerName: 'c2'})])]);
    modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
    modal.requestMarketplace = async () => { throw new Error('Restart of blue stopped at readiness.'); };
    const row = rowOf(modal, 'repo/a');
    await click(modal, buttonOf(linesOf(row)[0], 'restart_agent', 'blue'), '[data-agent-action]');
    const requests = [];
    modal.requestMarketplace = async (body) => { requests.push(body); return withInstances(modal, [instance('green', {containerName: 'c2'})]); };
    await click(modal, disableOf(linesOf(row)[0]), '[data-agent-disable]');
    assert.deepEqual(requests, [{action: 'disable_agent', agentRef: 'repo/a', instance: 'c1'}]);
    assert.doesNotMatch(allText(row), /stopped at readiness/);
    modal.applyMarketplaceSnapshot(structuredClone(modal.state.marketplace));
    modal.requestMarketplace = async () => modal.state.marketplace;
    await click(modal, buttonOf(row, 'restart_agent', 'green'), '[data-agent-action]');
    assert.doesNotMatch(allText(row), /stopped at readiness/);
});

test('G6: the note of an action that is still pending survives a snapshot without its instance', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue'), instance('green')])]);
    modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
    let fail;
    modal.requestMarketplace = () => new Promise((_resolve, reject) => { fail = reject; });
    const row = rowOf(modal, 'repo/a');
    const running = click(modal, buttonOf(linesOf(row)[0], 'restart_agent', 'blue'), '[data-agent-action]');
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('green')]));
    assert.deepEqual(Object.values(modal.state.agentNotes).map(note => note.type), ['pending']);
    fail(new Error('Restart of blue stopped at readiness.'));
    await running;
    assert.match(allText(row), /stopped at readiness/, 'the outcome of the action is still reported');
});

// G7 ------------------------------------------------------------------------------------------------

test('G7a: the production notice has a labelled Dismiss that lasts until production is switched off and on', async (t) => {
    const modal = await createModal(t, [agent('repo/a')], {production: true});
    assert.equal(modal.noticeEl.hidden, false);
    const dismiss = elements(modal.noticeEl).find(item => item.tagName === 'button');
    assert.equal(dismiss.textContent, 'Dismiss');
    assert.match(dismiss['aria-label'], /notice/i);
    dismiss.listeners.click[0]({});
    assert.equal(modal.noticeEl.hidden, true);
    assert.equal(active(), modal.agentSearchInput, 'the focus goes to the search of the open tab');
    modal.renderState();
    assert.equal(modal.noticeEl.hidden, true, 'a rerender keeps it dismissed');
    modal.applyMarketplaceSnapshot({...modal.state.marketplace, permissions: {...modal.state.marketplace.permissions, production: false}});
    assert.equal(modal.noticeEl.hidden, true);
    modal.applyMarketplaceSnapshot({...modal.state.marketplace, permissions: {...modal.state.marketplace.permissions, production: true}});
    assert.equal(modal.noticeEl.hidden, false, 'it comes back with production');
});

test('G7a: an information note on a row can be dismissed', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('', {reinstall: {available: false, reason: {code: 'agent_draining', message: 'Use Restart.'}}})])]);
    const row = rowOf(modal, 'repo/a');
    await click(modal, buttonOf(row, 'reinstall_agent'), '[data-agent-action]');
    assert.equal(noteOf(row).className, 'marketplace-agent-note info');
    const dismiss = elements(noteOf(row)).find(item => item.dataset.dismissNote);
    assert.ok(dismiss, 'an information note has a Dismiss button');
    assert.match(dismiss['aria-label'], /Dismiss/);
    await click(modal, dismiss, '[data-dismiss-note]');
    assert.equal(noteOf(row).hidden, true);
    assert.ok(active() && row.contains(active()), 'the focus stays in the row');
});

test('G7b: several instances each have their own Disable and the row toggle is hidden', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c-blue'}), instance('green', {containerName: 'c-green'})])]);
    const requests = record(modal);
    const row = rowOf(modal, 'repo/a');
    assert.equal(toggleOf(row).hidden, true);
    const [blue, green] = linesOf(row);
    assert.match(disableOf(green)['aria-label'], /green/);
    assert.match(disableOf(blue)['aria-label'], /blue/);
    assert.equal(disableOf(green).textContent, 'Disable');
    await click(modal, disableOf(green), '[data-agent-disable]');
    assert.deepEqual(requests, [{action: 'disable_agent', agentRef: 'repo/a', instance: 'c-green'}]);
    await click(modal, toggleOf(row), '[data-agent-ref]');
    assert.equal(requests.length, 1, 'the hidden toggle cannot disable an unnamed instance');
});

test('G7b: the busy state, the note and the focus of Disable belong to its instance', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c-blue'}), instance('green', {containerName: 'c-green'})])]);
    let finish;
    modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
    modal.requestMarketplace = () => new Promise((_resolve, reject) => { finish = reject; });
    const row = rowOf(modal, 'repo/a');
    const [blue, green] = linesOf(row);
    disableOf(green).focus();
    const running = click(modal, disableOf(green), '[data-agent-disable]');
    assert.equal(disableOf(green).textContent, 'Disabling…');
    assert.equal(disableOf(green)['aria-busy'], 'true');
    assert.equal(disableOf(blue)['aria-busy'], 'false');
    assert.equal(disableOf(blue)['aria-disabled'], 'true', 'one change at a time');
    assert.equal(active(), disableOf(green));
    finish(new Error('Disable refused.'));
    await running;
    assert.equal(disableOf(green).textContent, 'Disable');
    assert.match(noteText(noteOf(green)), /Disable refused/);
    assert.equal(noteOf(blue).hidden, true);
    assert.equal(noteOf(row).hidden, true);
    await click(modal, elements(noteOf(green)).find(item => item.dataset.dismissNote), '[data-dismiss-note]');
    assert.equal(noteOf(green).hidden, true);
    assert.ok(green.contains(active()), 'the focus stays on the same instance line');
});

test('G7b: Disable keeps its availability in production and is absent for viewers', async (t) => {
    const production = await createModal(t, [agent('repo/a', [instance('blue'), instance('green')])], {canRestart: false, canReinstall: false, production: true});
    for (const line of linesOf(rowOf(production, 'repo/a'))) assert.equal(disableOf(line)['aria-disabled'], 'false');
    const viewer = await createModal(t, [agent('repo/a', [instance('blue'), instance('green')])], {canManage: false});
    assert.equal(elements(viewer.agentsEl).filter(item => 'agentDisable' in item.dataset).length, 0);
});

test('G7b: a single instance keeps the toggle and sends its container when it is known', async (t) => {
    for (const [records, expected] of [
        [[instance('', {containerName: 'c-only'})], {action: 'disable_agent', agentRef: 'repo/a', instance: 'c-only'}],
        [[instance('')], {action: 'disable_agent', agentRef: 'repo/a'}],
    ]) {
        const modal = await createModal(t, [agent('repo/a', records)]);
        const requests = record(modal);
        const row = rowOf(modal, 'repo/a');
        assert.notEqual(toggleOf(row).hidden, true);
        await click(modal, toggleOf(row), '[data-agent-ref]');
        assert.deepEqual(requests, [expected]);
        await click(modal, buttonOf(row, 'restart_agent'), '[data-agent-action]');
        assert.deepEqual(requests[1], {action: 'restart_agent', agentRef: 'repo/a'}, 'Restart bodies are unchanged');
    }
});

test('G7b: the Disable of an instance that is gone sends nothing', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c-blue'}), instance('green', {containerName: 'c-green'})])]);
    const requests = record(modal);
    const stale = disableOf(linesOf(rowOf(modal, 'repo/a'))[1]);
    assert.ok(stale, 'the line has a Disable');
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue', {containerName: 'c-blue'})]));
    await click(modal, stale, '[data-agent-disable]');
    assert.deepEqual(requests, []);
});

// Review follow-ups ---------------------------------------------------------------------------------

test('a button of an instance that was disabled explains that the agent is not enabled', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'})])]);
    const requests = record(modal);
    const row = rowOf(modal, 'repo/a');
    const restart = buttonOf(row, 'restart_agent', 'blue');
    modal.applyMarketplaceSnapshot(withInstances(modal, [], {active: false, status: 'disabled', running: false,
        restart: {available: false, reason: {code: 'not_enabled', message: 'This agent is not enabled.'}}}));
    await click(modal, restart, '[data-agent-action]');
    assert.deepEqual(requests, []);
    assert.match(noteText(noteOf(row)), /^This agent is not enabled\./);
});

test('the duplicate marker and the names of a line follow the records that share its alias', async (t) => {
    const modal = await createModal(t, [agent('repo/a', [instance('blue', {containerName: 'c1'}), instance('green', {containerName: 'c2'})])]);
    const row = rowOf(modal, 'repo/a');
    const [blue] = linesOf(row);
    const marker = line => line.querySelector('.marketplace-agent-instance-id');
    assert.equal(marker(blue).hidden, true);
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue', {containerName: 'c1'}), instance('blue', {containerName: 'c3'})]));
    const [first] = linesOf(row);
    assert.notEqual(first, blue, 'an alias two records share no longer names the line that had it');
    assert.equal(marker(first).hidden, false);
    assert.equal(marker(first).textContent, 'c1');
    assert.match(first['aria-label'], /c1/);
    assert.match(disableOf(first)['aria-label'], /c1/);
    modal.applyMarketplaceSnapshot(withInstances(modal, [instance('blue', {containerName: 'c1'}), instance('green', {containerName: 'c2'})]));
    const [single] = linesOf(row);
    assert.equal(marker(single).hidden, true);
    assert.doesNotMatch(single['aria-label'], /c1/);
    assert.doesNotMatch(disableOf(single)['aria-label'], /c1/);
});

test('a refusal that is not about the administrator does not close the settings', async (t) => {
    globalThis.__marketplaceResolveSettingsUrl = () => '/settings/a';
    for (const code of ['csrf_invalid', 'browser_csrf_invalid', 'control_origin_required', 'browser_origin_required', 'disabled_in_production', 'agent_action_forbidden']) {
        const modal = await createModal(t, [agent('repo/a')], {}, {settings: settingsItem()});
        const restart = buttonOf(rowOf(modal, 'repo/a'), 'restart_agent');
        await modal.openAgentSettings('a-settings', rowOf(modal, 'repo/a').querySelector('[data-agent-settings-key]'));
        const refused = Object.assign(new Error(code), {status: 403, code});
        modal.requestMarketplace = async () => { throw refused; };
        modal.fetchMarketplaceHalf = async () => ({agents: structuredClone(modal.state.marketplace.agents)});
        await click(modal, restart, '[data-agent-action]');
        assert.equal(modal.detailsViewEl.hidden, false, code);
        assert.equal(modal.canManageMarketplace(), true, code);
    }
});

test('a lost session during the catalog read after an accepted action revokes management', async (t) => {
    const modal = await createModal(t, [agent('repo/a')]);
    modal.fetchMarketplaceHalf = async () => { throw Object.assign(new Error('Sign in again.'), {status: 401}); };
    const originalProof = globalThis.__marketplaceFetchMarketplaceProof;
    globalThis.__marketplaceFetchMarketplaceProof = async () => ({header: 'x-proof', csrfToken: 'proof'});
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init = {}) => (init.method === 'POST'
        ? Response.json({ok: true, marketplace: null}) : Response.json({ok: false}, {status: 401}));
    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalProof === undefined) delete globalThis.__marketplaceFetchMarketplaceProof;
        else globalThis.__marketplaceFetchMarketplaceProof = originalProof;
    });
    await modal.requestMarketplace({action: 'restart_agent', agentRef: 'repo/a'}, {raw: true});
    assert.equal(modal.canManageMarketplace(), false);
});
