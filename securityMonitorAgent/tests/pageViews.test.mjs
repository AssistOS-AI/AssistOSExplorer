import assert from 'node:assert/strict';
import test from 'node:test';

import { SecurityMonitorAgents } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-agents.js';
import { SecurityMonitorHealth } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-health.js';
import { SecurityMonitorPrograms } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-programs.js';
import { SecurityMonitorSettings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-settings.js';
import { SecurityMonitorButton } from '../IDE-plugins/security-monitor/security-monitor-button.js';
import { Element, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

const AGENTS = [
    { agent: 'AchillesIDE/roboWorkAgent', monitoring: { enabled: true }, mode: 'relaxed', exceptions: [], learning: { state: 'learning', until: '2026-12-12T10:00:00Z' }, knownPrograms: 12, lastSeenAt: '2026-12-11T09:00:00Z' },
    { agent: 'AchillesIDE/gitAgent', monitoring: { enabled: false, offSince: '2026-12-10T08:00:00Z', offBy: '<b>alice</b>' }, mode: 'strict', exceptions: [], learning: { state: 'learned' }, knownPrograms: 3, lastSeenAt: null },
    { agent: 'local-llms/local-llm', monitoring: { enabled: true }, mode: 'relaxed', exceptions: ['R6'], learning: { state: 'learned' }, knownPrograms: 7, lastSeenAt: '2026-12-11T09:30:00Z' },
    { agent: 'ploinky', kind: 'ploinky', learning: { state: 'learned' }, knownPrograms: 40, lastSeenAt: '2026-12-11T09:31:00Z' },
];

function agentsView(t, callMonitor) {
    installDocument(t);
    const root = makeRoot({ 'agents-rows': 'tbody', 'agents-empty': 'p' });
    const calls = [];
    const view = new SecurityMonitorAgents(root, {
        callMonitor: callMonitor || (async (name, args) => { calls.push([name, args]); return name.endsWith('_list') ? { ok: true, agents: AGENTS } : { ok: true }; }),
        setStatus: () => {},
    });
    view.initialize();
    return { view, root, calls, rows: root.byRole('agents-rows') };
}

const row = (env, agent) => env.rows.children.find((candidate) => candidate.dataset.agent === agent);

test('Agents tab: one row per agent, a Ploinky row without a switch, and "monitoring off since <date>, by <admin>" as text', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    assert.equal(env.rows.children.length, 4);
    assert.equal(env.rows.children.at(-1).dataset.kind, 'ploinky', 'Ploinky\'s row comes last');
    assert.equal(row(env, 'ploinky').byRole('switch'), null);
    // Ploinky's row offers its exceptions and "Learn again" (review fix M3), and nothing else: no switch, no mode.
    assert.deepEqual(row(env, 'ploinky').querySelectorAll('button').map((element) => element.textContent).sort(), ['Learn again', 'Save changes']);
    assert.equal(row(env, 'ploinky').find((element) => element.tagName === 'select'), null);
    assert.match(row(env, 'ploinky').textContent, /always watched/);
    assert.equal(row(env, 'AchillesIDE/gitAgent').byRole('off-since').textContent, 'Monitoring off since 2026-12-10 08:00:00 UTC, by <b>alice</b>');
    assert.equal(row(env, 'AchillesIDE/roboWorkAgent').byRole('off-since'), null);
    assert.match(row(env, 'AchillesIDE/roboWorkAgent').textContent, /Learning until 2026-12-12 10:00:00 UTC/);
    assert.match(row(env, 'AchillesIDE/roboWorkAgent').textContent, /12/);
});

test('Agents tab: the monitoring control is a switch with its state, learning is a badge, and an unknown time says only "Monitoring off"', async (t) => {
    const agents = [...AGENTS, { agent: 'AchillesIDE/dpuAgent', monitoring: { enabled: false, offBy: 'bob' }, mode: 'strict', exceptions: [], learning: { state: 'learned' }, knownPrograms: 1, lastSeenAt: null }];
    const env = agentsView(t, async (name) => (name.endsWith('_list') ? { ok: true, agents } : { ok: true }));
    await env.view.load();
    const on = row(env, 'AchillesIDE/roboWorkAgent').byRole('switch');
    const off = row(env, 'AchillesIDE/gitAgent').byRole('switch');
    assert.deepEqual([on.tagName, on.getAttribute('role'), on.getAttribute('aria-checked'), on.textContent], ['button', 'switch', 'true', 'On']);
    assert.deepEqual([off.getAttribute('aria-checked'), off.textContent], ['false', 'Off']);
    const badges = (ref) => row(env, ref).find((element) => element.className.startsWith('status-badge'));
    assert.deepEqual([badges('AchillesIDE/gitAgent').className, badges('AchillesIDE/gitAgent').textContent], ['status-badge success', 'Learned']);
    assert.deepEqual([badges('AchillesIDE/roboWorkAgent').className, badges('AchillesIDE/roboWorkAgent').textContent], ['status-badge sm-learning', 'Learning']);
    assert.equal(row(env, 'AchillesIDE/dpuAgent').byRole('off-since').textContent, 'Monitoring off, by bob', 'no dash for a time the monitor does not know');
});

test('Agents tab: "Save changes" shows only once a row is edited, and the exception summary names the rules', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    const local = row(env, 'local-llms/local-llm');
    const save = local.byText('button', 'Save changes');
    const summary = local.find((element) => element.tagName === 'summary');
    assert.equal(save.hidden, true, 'nothing to save yet');
    assert.equal(summary.textContent, 'R6');
    assert.equal(row(env, 'AchillesIDE/roboWorkAgent').find((element) => element.tagName === 'summary').textContent, 'None');
    const boxes = local.querySelectorAll('input');
    boxes[1].checked = true;
    await boxes[1].fire('change');
    assert.equal(save.hidden, false, 'an edited exception shows the button');
    assert.equal(summary.textContent, 'R2, R6');
    const other = row(env, 'AchillesIDE/roboWorkAgent');
    const select = other.find((element) => element.tagName === 'select');
    select.value = 'strict';
    await select.fire('change');
    assert.equal(other.byText('button', 'Save changes').hidden, false, 'an edited mode shows the button');
    env.view.render();
    assert.equal(row(env, 'local-llms/local-llm').byText('button', 'Save changes').hidden, false, 'a redraw keeps an unsaved row editable');
    assert.equal(row(env, 'ploinky').byText('button', 'Save changes').hidden, true);
});

test('Agents tab: switching monitoring off asks first, then calls the tool; switching on needs no confirmation', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    await row(env, 'AchillesIDE/roboWorkAgent').byRole('switch').click();
    assert.equal(env.calls.filter(([name]) => name === 'security_monitor_agent_monitoring_set').length, 0);
    await row(env, 'AchillesIDE/roboWorkAgent').byRole('switch-confirm').click();
    await flush();
    await row(env, 'AchillesIDE/gitAgent').byRole('switch').click();
    await flush();
    const sets = env.calls.filter(([name]) => name === 'security_monitor_agent_monitoring_set').map(([, args]) => args);
    assert.deepEqual(sets, [{ agent: 'AchillesIDE/roboWorkAgent', enabled: false }, { agent: 'AchillesIDE/gitAgent', enabled: true }]);
});

test('Agents tab: mode and rule exceptions, including R6, are saved as one call; learn again is its own call', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    const local = row(env, 'local-llms/local-llm');
    const boxes = local.querySelectorAll('input');
    assert.equal(boxes.length, 13);
    assert.equal(boxes[5].checked, true, 'R6 is shown as an exception where the agent excepts it');
    boxes[5].checked = false;
    await boxes[5].fire('change');
    boxes[1].checked = true;
    await boxes[1].fire('change');
    const select = local.find((element) => element.tagName === 'select');
    select.value = 'strict';
    await select.fire('change');
    await local.byText('button', 'Save changes').click();
    await flush();
    await row(env, 'AchillesIDE/roboWorkAgent').byText('button', 'Learn again').click();
    await flush();
    const modeCall = env.calls.find(([name]) => name === 'security_monitor_agent_mode_set');
    assert.deepEqual(modeCall[1], { agent: 'local-llms/local-llm', mode: 'strict', exceptions: ['R2'], r6Enabled: true });
    boxes[5].checked = true;
    await boxes[5].fire('change');
    await local.byText('button', 'Save changes').click();
    await flush();
    const r6Call = env.calls.filter(([name]) => name === 'security_monitor_agent_mode_set').at(-1);
    assert.deepEqual([r6Call[1].exceptions.includes('R6'), r6Call[1].r6Enabled], [true, false], 'R6 is switched off both ways');
    assert.deepEqual(env.calls.find(([name]) => name === 'security_monitor_agent_learn_again')[1], { agent: 'AchillesIDE/roboWorkAgent' });
});

test('Agents tab: a failed change says so and leaves the list as the tool reports it', async (t) => {
    const statuses = [];
    installDocument(t);
    const root = makeRoot({ 'agents-rows': 'tbody', 'agents-empty': 'p' });
    const view = new SecurityMonitorAgents(root, {
        callMonitor: async (name) => { if (name.endsWith('_set')) throw new Error('not allowed'); return { agents: AGENTS }; },
        setStatus: (message) => statuses.push(message),
    });
    view.initialize();
    await view.load();
    await row({ rows: root.byRole('agents-rows') }, 'AchillesIDE/gitAgent').byRole('switch').click();
    await flush();
    assert.match(statuses.at(-1), /not saved: not allowed/);
});

test('Programs tab: lists known programs with first-seen dates as text; Remove asks first and then calls the tool', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'programs-agent': 'select', 'programs-rows': 'tbody', 'programs-empty': 'p' });
    const calls = [];
    const view = new SecurityMonitorPrograms(root, {
        callMonitor: async (name, args) => {
            calls.push([name, args]);
            return name === 'security_monitor_programs_list'
                ? { ok: true, programs: [{ key: 'k1', name: '<i>node</i>', exe: { path: '/usr/bin/node', sha256: 'b'.repeat(64) }, firstSeenAt: '2026-12-01T00:00:00Z', lastSeenAt: '2026-12-11T00:00:00Z' }] }
                : { ok: true };
        },
    });
    view.initialize();
    view.setAgents([{ agent: 'AchillesIDE/roboWorkAgent', isPloinky: false }, { agent: 'ploinky', isPloinky: true }]);
    assert.deepEqual(root.byRole('programs-agent').children.map((option) => option.value), ['AchillesIDE/roboWorkAgent', 'ploinky'], 'Ploinky\'s own list is selectable, last');
    await view.load();
    const rows = root.byRole('programs-rows');
    assert.equal(rows.children.length, 1);
    assert.match(rows.textContent, /<i>node<\/i>/);
    assert.match(rows.textContent, /2026-12-01 00:00:00 UTC/);
    await rows.children[0].byText('button', 'Remove').click();
    assert.equal(calls.filter(([name]) => name === 'security_monitor_program_remove').length, 0);
    await rows.children[0].byText('button', 'Confirm: remove').click();
    await flush();
    assert.deepEqual(calls.find(([name]) => name === 'security_monitor_program_remove')[1], { agent: 'AchillesIDE/roboWorkAgent', key: 'k1' });
});

function settingsView(t, { answer, updates = [] } = {}) {
    installDocument(t);
    const root = makeRoot({
        'settings-ai-model': 'select', 'settings-ai-hint': 'p', 'settings-learning-minutes': 'input',
        'settings-retention': 'div', 'settings-known-bad': 'textarea', 'settings-private-home': 'div', 'settings-message': 'p', 'settings-save': 'button',
    });
    const view = new SecurityMonitorSettings(root, {
        callMonitor: async (name, args) => {
            if (name === 'security_monitor_settings_update') { updates.push(args); return { ok: true }; }
            return { ok: true, settings: answer || { ai: { model: null, models: ['soul_gateway/small', 'soul_gateway/large'] }, learningWindowHours: 24, retention: { recordsDays: 30, evidenceDays: 90 }, knownBad: [] } };
        },
        setStatus: () => {},
    });
    view.initialize();
    view.setAgents([{ agent: 'AchillesIDE/roboWorkAgent', scanPrivateHome: true }, { agent: 'AchillesIDE/gitAgent', scanPrivateHome: false }]);
    return { view, root, updates };
}

test('Settings tab: the AI is off until a model is chosen, and the model list is the one the tool loaded', async (t) => {
    const env = settingsView(t);
    await env.view.load();
    const model = env.root.byRole('settings-ai-model');
    assert.deepEqual(model.children.map((option) => option.value), ['', 'soul_gateway/small', 'soul_gateway/large']);
    assert.match(model.children[0].textContent, /Off/);
    assert.equal(model.value, '');
    for (const role of ['settings-recipients', 'settings-email-enabled', 'settings-summary-hour']) assert.equal(env.root.byRole(role), null, `${role}: the Settings tab has no e-mail control`);
    assert.equal(env.root.byRole('settings-retention').children.length, 2);
    assert.equal(env.root.byRole('settings-private-home').children.length, 2);
});

test('Settings tab: the model list is asked for from its own tool when the tab opens, after the settings are drawn; a failure leaves the list empty with a hint', async (t) => {
    installDocument(t);
    const root = makeRoot({
        'settings-ai-model': 'select', 'settings-ai-hint': 'p', 'settings-learning-minutes': 'input',
        'settings-retention': 'div', 'settings-known-bad': 'textarea', 'settings-private-home': 'div', 'settings-message': 'p', 'settings-save': 'button',
    });
    const calls = [];
    let models = { ok: true, models: ['soul_gateway/small'], selected: 'soul_gateway/old', enabled: true };
    const view = new SecurityMonitorSettings(root, {
        callMonitor: async (name) => {
            calls.push(name);
            if (name === 'security_monitor_ai_models_list') { if (models instanceof Error) throw models; return models; }
            return { ok: true, settings: { ai: { model: 'soul_gateway/old', dailyBudget: 200 }, learningWindowHours: 24, retention: { recordsDays: 30 }, knownBad: [] } };
        },
        setStatus: () => {},
    });
    view.initialize();
    await view.load();
    assert.deepEqual(calls, ['security_monitor_settings_get', 'security_monitor_ai_models_list']);
    const select = root.byRole('settings-ai-model');
    assert.deepEqual(select.children.map((option) => option.value), ['', 'soul_gateway/old', 'soul_gateway/small'], 'the stored model stays a choice even when the gateway no longer lists it');
    assert.equal(select.value, 'soul_gateway/old');
    models = new Error('gateway not ready');
    await view.load();
    assert.deepEqual(select.children.map((option) => option.value), ['', 'soul_gateway/old']);
    assert.match(root.byRole('settings-ai-hint').textContent, /could not be loaded/);
});

test('Settings tab: saving sends the edited values; the AI stays off unless a model is chosen', async (t) => {
    const env = settingsView(t);
    await env.view.load();
    env.root.byRole('settings-known-bad').value = 'C'.repeat(64);
    env.root.byRole('settings-learning-minutes').value = '2880';
    env.view.privateHomeInputs.get('AchillesIDE/gitAgent').checked = true;
    await env.view.submit();
    assert.deepEqual(env.updates[0], {
        learningWindowHours: 48, knownBad: ['c'.repeat(64)],
        privateHomeScan: { 'AchillesIDE/gitAgent': true },
    });
    env.root.byRole('settings-ai-model').value = 'soul_gateway/large';
    await env.view.submit();
    assert.equal(env.updates[1].ai.model, 'soul_gateway/large');
    assert.equal('privateHomeScan' in env.updates[1], false, 'an unchanged private-home choice is not sent: the monitor refuses unknown settings fields');
    assert.deepEqual(Object.keys(env.updates[1]), ['ai']);
});

test('Settings tab: the learning window is set in minutes (5 minutes for the acceptance run), and values the form cannot hold are refused', async (t) => {
    const env = settingsView(t, { answer: { ai: { model: null }, learningWindowHours: 24, retention: { recordsDays: 30 }, knownBad: [] } });
    await env.view.load();
    assert.equal(env.root.byRole('settings-learning-minutes').value, '1440', 'the 24 hours of the monitor are shown as minutes');
    env.root.byRole('settings-learning-minutes').value = '5';
    await env.view.submit();
    assert.equal(env.updates[0].learningWindowHours, 5 / 60);
    assert.equal('email' in env.updates[0], false, 'no e-mail settings are sent');
    env.root.byRole('settings-learning-minutes').value = '1';
    await env.view.submit();
    assert.equal(env.updates[1].learningWindowHours, 1 / 60, 'one minute is the least');
    // Untouched, the stored window goes back exactly as it was, and values the form cannot hold are refused.
    await env.view.load();
    await env.view.submit();
    assert.equal('learningWindowHours' in env.updates[2], false);
    for (const [role, value] of [['settings-learning-minutes', '0.5'], ['settings-learning-minutes', '43201'], ['settings-learning-minutes', '7.5']]) {
        await env.view.load();
        env.root.byRole(role).value = value;
        await env.view.submit();
        assert.match(env.root.byRole('settings-message').textContent, /whole number/, `${role} ${value}`);
    }
    assert.equal(env.updates.length, 3, 'nothing was sent for them');
});

test('Settings tab: invalid input is refused on the page and nothing is sent', async (t) => {
    const env = settingsView(t);
    await env.view.load();
    for (const [role, value, message] of [['settings-known-bad', 'xyz', /not a SHA-256/], ['settings-learning-minutes', '0', /whole number/]]) {
        await env.view.load();
        env.root.byRole(role).value = value;
        await env.view.submit();
        assert.match(env.root.byRole('settings-message').textContent, message);
    }
    assert.deepEqual(env.updates, []);
});

// Health banner on the page.
test('Health banner: shown with its conditions as text, redrawn from the last answer so the stream age keeps counting', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'health-banner': 'div' });
    let clock = 1_000_000;
    const view = new SecurityMonitorHealth(root, {
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true, ageMs: 10_000 }, scanner: { state: 'not-running' } } }),
        now: () => clock,
        schedule: () => 0,
        unschedule: () => {},
    });
    view.initialize();
    await view.refresh();
    const banner = root.byRole('health-banner');
    assert.equal(banner.hidden, false);
    assert.deepEqual(banner.children.map((child) => child.dataset.condition), ['scanner']);
    assert.match(banner.textContent, /file scanner has stopped reporting/);
    clock += 6_000;
    view.render();
    assert.deepEqual(banner.children.map((child) => child.dataset.condition), ['stream', 'scanner']);
});

test('Health banner: hidden when healthy, and a failed status call shows that the monitor did not answer', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'health-banner': 'div' });
    let healthy = true;
    const view = new SecurityMonitorHealth(root, {
        callMonitor: async () => { if (!healthy) throw new Error('HTTP 503'); return { ok: true, status: { stream: { connected: true, ageMs: 100 } } }; },
        now: () => 5, schedule: () => 0, unschedule: () => {},
    });
    view.initialize();
    await view.refresh();
    assert.equal(root.byRole('health-banner').hidden, true);
    healthy = false;
    await view.refresh();
    assert.equal(root.byRole('health-banner').hidden, false);
    assert.match(root.byRole('health-banner').textContent, /did not answer: HTTP 503/);
});

test('Health banner renders policy and late-answer warnings and clears them after recovery', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'health-banner': 'div', 'health-announcer': 'p' });
    let banners = [{ code: 'policy-not-applied' }, { code: 'late-answers-dropped' }];
    const view = new SecurityMonitorHealth(root, { callMonitor: async () => ({ status: { stream: { connected: true, ageMs: 0 }, banners } }), now: () => 1 });
    view.initialize();
    await view.refresh();
    const banner = root.byRole('health-banner');
    assert.deepEqual(banner.children.map((element) => [element.dataset.condition, element.className]), [['policy-not-applied', 'sm-health sm-health-error'], ['late-answers-dropped', 'sm-health sm-health-warn']]);
    banners = [];
    await view.refresh();
    assert.equal(banner.hidden, true);
    assert.equal(banner.children.length, 0);
});

test('Monitoring switch reports pending, error and acknowledged policy while reloading rows', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'agents-rows': 'tbody', 'agents-empty': 'p' });
    const statuses = [];
    let state = 'pending';
    let loads = 0;
    const view = new SecurityMonitorAgents(root, { setStatus: (value) => statuses.push(value), callMonitor: async (name) => {
        if (name.endsWith('_list')) { loads += 1; return { agents: AGENTS }; }
        return { policy: { state } };
    } });
    view.initialize();
    await view.load();
    for (state of ['pending', 'error', 'sent']) {
        await row({ rows: root.byRole('agents-rows') }, 'AchillesIDE/gitAgent').byRole('switch').click();
        await flush();
        assert.match(statuses.at(-1), state === 'sent' ? /switched on/i : /saved.*not acknowledged/i);
    }
    assert.equal(loads, 4);
});

test('Settings form sends only edited fields and reports policy acknowledgement across reloads', async (t) => {
    const env = settingsView(t);
    let state = 'pending';
    let loads = 0;
    const calls = [];
    env.view.callMonitor = async (name, args) => {
        if (name === 'security_monitor_settings_update') { calls.push(args); return { policy: { state } }; }
        if (name === 'security_monitor_settings_get') { loads += 1; return { settings: { ai: { model: null }, learningWindowHours: 24, retention: { recordsDays: 30, evidenceDays: 90 }, knownBad: ['b'.repeat(64)] } }; }
        return { models: [] };
    };
    await env.view.load();
    for (state of ['pending', 'error', 'sent']) {
        env.view.retentionInputs.get('recordsDays').value = '31';
        env.view.privateHomeInputs.get('AchillesIDE/gitAgent').checked = true;
        await env.view.submit();
        assert.deepEqual(calls.at(-1), { retention: { recordsDays: 31 }, privateHomeScan: { 'AchillesIDE/gitAgent': true } });
        assert.match(env.root.byRole('settings-message').textContent, state === 'sent' ? /^Settings saved\.$/ : /saved.*not acknowledged/i);
    }
    assert.equal(loads, 4);
});

// The account-menu entry.
test('the account-menu entry hides itself for a user who is not an administrator and shows for an administrator', () => {
    const originalUser = globalThis.assistOS;
    const make = (user) => {
        globalThis.assistOS = { user };
        const element = new Element('div');
        element.querySelector = () => null;
        element.getAttribute = () => '';
        const button = new SecurityMonitorButton(element, () => {});
        button.afterRender();
        return element;
    };
    try {
        assert.equal(make({ roles: ['user'] }).hidden, true);
        assert.equal(make({ roles: ['admin', 'guest'] }).hidden, true);
        assert.equal(make({ username: 'admin' }).hidden, false);
        assert.equal(make({ username: 'alice' }).hidden, true);
        assert.equal(make({ roles: ['admin'] }).hidden, false);
    } finally {
        if (originalUser === undefined) delete globalThis.assistOS; else globalThis.assistOS = originalUser;
    }
});

test('the account-menu entry opens the page in a new tab through the component hash', () => {
    const opened = [];
    const previous = { location: globalThis.location, open: globalThis.open };
    globalThis.location = { href: 'https://explorer.example/#file-exp/' };
    globalThis.open = (...parameters) => opened.push(parameters);
    try {
        new SecurityMonitorButton(new Element('div'), () => {}).openPage();
    } finally {
        globalThis.location = previous.location;
        globalThis.open = previous.open;
    }
    assert.deepEqual(opened, [['https://explorer.example/#security-monitor-page', '_blank', 'noopener,noreferrer']]);
});
