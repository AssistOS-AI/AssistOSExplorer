import { catalog, target } from './robotFixtures.mjs';
// E-mail alerts are deferred (owner decision 2026-12-11: "leave the csvMail part off the implementation for now; for now the
// admin should see the alerts in the UI"). These tests pin what that decision changes: no notifier child, no notifier
// operations or tool, no e-mail state in the status, the settings or the page, and the alert indicator of the account-menu
// entry, which shows the open High findings from `security_monitor_status_get`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { actorForIpc } from '../lib/admin.mjs';
import * as baseline from '../lib/baseline.mjs';
import { OPS } from '../lib/ops/index.mjs';
import * as rules from '../lib/rules.mjs';
import { startCore } from '../server/core.mjs';
import { SecurityMonitorButton } from '../IDE-plugins/security-monitor/security-monitor-button.js';
import { normalizeFinding, normalizeStatus, settingsPatch } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { healthConditions } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { agentRoot, createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { Element, finding, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);

// The page's api module imports Explorer's own modules by absolute URL path, which Node cannot resolve. These stand-ins keep
// `ensureSuccess` and `parseToolResult` as Explorer has them (explorerApi.js); `callAgentTool` is what Explorer answers a lapsed
// session with an alert and a redirect through, so the stand-in fails the test if the indicator ever goes through it.
const EXPLORER_API_STUB = `
export class ToolError extends Error { constructor(code, message, data = null) { super(message); this.name = 'ToolError'; this.code = code; this.data = data; } }
export function parseToolResult(payload) {
    if (!payload) return null;
    if (typeof payload !== 'string') {
        if (Object.prototype.hasOwnProperty.call(payload, 'json')) return payload.json;
        const block = Array.isArray(payload.content) ? payload.content.find((item) => item?.type === 'text' && typeof item.text === 'string') : null;
        if (block?.text) { try { return JSON.parse(block.text); } catch { return null; } }
    }
    return null;
}
function extractToolText(payload) {
    const block = Array.isArray(payload?.content) ? payload.content.find((item) => item?.type === 'text') : null;
    return block?.text || '';
}
export function ensureSuccess(payload) {
    if (payload && typeof payload === 'object' && payload.isError === true) {
        throw new ToolError('tool_error', extractToolText(payload).trim() || 'Tool execution failed', { payload });
    }
    const parsed = parseToolResult(payload);
    if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'ok') && parsed.ok === false) {
        throw new ToolError('tool_error', typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error : 'Tool execution failed', parsed);
    }
}
export async function callAgentTool() { throw new Error('the indicator must not use callAgentTool: it alerts and redirects on a lapsed session'); }
`;
const AUTH_STUB = 'export async function fetchMarketplaceProof() { return { header: "x", csrfToken: "y" }; }';
registerHooks({
    resolve(specifier, context, nextResolve) {
        const stub = { '/explorer/services/infrastructure/explorerApi.js': EXPLORER_API_STUB, '/explorer/services/infrastructure/authApi.js': AUTH_STUB }[specifier];
        if (stub) return { url: `data:text/javascript;base64,${Buffer.from(stub).toString('base64')}`, shortCircuit: true };
        return nextResolve(specifier, context);
    },
});
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const pluginDir = path.join(agentRoot, 'IDE-plugins', 'security-monitor');
const pageDir = path.join(pluginDir, 'components', 'security-monitor-page');
const read = (file) => fs.readFileSync(file, 'utf8');
const AGENT = 'AchillesIDE/gitAgent';

async function open(t, { directory = null, aiAdapters } = {}) {
    const dir = directory || await tempDir(t);
    const clock = createClock();
    const core = await startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: dir, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' },
        now: clock.now, rules, baseline, startStream: false, timers: false, aiAdapters,
    });
    const call = (op, args = {}, actor = admin) => core.dispatch({ op, args, actor });
    return { core, call, clock, directory: dir };
}

// ----- the agent -----

test('the notifier modules stay in the tree, unwired, with a header that says e-mail alerts are deferred and not started', () => {
    for (const file of ['server/notifier.mjs', 'lib/notifier/index.mjs', 'lib/ops/notify.mjs']) {
        const head = read(path.join(agentRoot, file)).split('\n').slice(0, 6).join('\n');
        assert.match(head, /deferred/i, file);
        assert.match(head, /not started/i, file);
    }
    for (const file of ['lib/notifier/notifier.mjs', 'lib/ops/notify.mjs']) assert.ok(fs.existsSync(path.join(agentRoot, file)), file);
    // Nothing that runs imports them.
    for (const file of ['server/children.mjs', 'server/supervisor.mjs', 'server/core.mjs', 'lib/ops/index.mjs', 'lib/ops/status.mjs', 'lib/ops/settings.mjs', 'lib/settings.mjs', 'lib/store.mjs']) {
        assert.doesNotMatch(read(path.join(agentRoot, file)), /from '[^']*(?:notifier\/(?!migrations)|ops\/notify|notify\.mjs)/, file);
    }
});

test('the notifier tool and operations are unknown to the core, for every caller', async (t) => {
    const { call } = await open(t);
    assert.equal(Object.keys(OPS).some((name) => /notify/.test(name)), false);
    await assert.rejects(call('security_monitor_notify_status'), { code: 'unknown_operation' });
    await assert.rejects(call('notify_findings_new', {}, { kind: 'internal', name: 'notifier' }), { code: 'unknown_operation' });
});

test('the existing notifier tables are still created, so a database stays compatible with a later re-enable', async (t) => {
    const { core } = await open(t);
    t.after(() => core.stop());
    const tables = core.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    assert.ok(tables.includes('notify_outbox'), tables.join(','));
});

test('status: no e-mail or notifier state, no e-mail banner, and the open findings counted by severity', async (t) => {
    const { core, call } = await open(t);
    t.after(() => core.stop());
    assert.deepEqual((await call('security_monitor_status_get')).status.openFindings, { high: 0, medium: 0, low: 0 });
    const make = (key, severity) => core.store.upsertFinding({ agent: AGENT, rule: 'R3', key, severity, title: key, at: 1000 });
    const dismissed = make('h-dismissed', 'high');
    make('h1', 'high'); make('h2', 'high'); make('m1', 'medium'); make('l1', 'low');
    core.store.setFindingStatus(dismissed.id, 'dismissed');
    const acknowledged = make('m-ack', 'medium');
    core.store.setFindingStatus(acknowledged.id, 'acknowledged');
    const { status } = await call('security_monitor_status_get');
    assert.deepEqual(status.openFindings, { high: 2, medium: 1, low: 1 }, 'only open findings count');
    assert.deepEqual(status.findings, { open: 4, acknowledged: 1, dismissed: 1, false_positive: 0 });
    assert.equal('email' in status || 'notifier' in status, false);
    assert.equal(status.banners.some((banner) => /^email/.test(banner.code)), false);
    assert.doesNotMatch(JSON.stringify(status), /e-?mail|csv ?mail|notif/i);
});

test('settings: no e-mail group is shown, and an e-mail key is refused with a clear bad_request that changes nothing', async (t) => {
    const { core, call } = await open(t);
    t.after(() => core.stop());
    const settings = (await call('security_monitor_settings_get')).settings;
    assert.deepEqual(Object.keys(settings).sort(), ['ai', 'knownBad', 'learningWindowHours', 'privateHomeScan', 'relearnMinutes', 'resourceAlerts', 'retention']);
    for (const email of [{ recipients: ['ops@example.org'] }, { enabled: false }, { summaryHourUtc: 9 }, {}, null]) {
        await assert.rejects(call('security_monitor_settings_update', { email }), { code: 'bad_request', message: /e-mail alerts are not available/i }, JSON.stringify(email));
    }
    await assert.rejects(call('security_monitor_settings_update', { learningWindowHours: 2, email: { enabled: true } }), { code: 'bad_request' });
    assert.equal(core.processor.settings.learningWindowHours, 24, 'a refused update changes nothing');
    assert.equal((await call('security_monitor_audit_list', { action: 'settings.update' })).entries.length, 0, 'and writes no audit row');
});

test('a database whose stored settings still hold an e-mail group opens, shows no e-mail setting and drops the group on the next save', async (t) => {
    const first = await open(t);
    first.core.store.writeSettings({ ...first.core.processor.settings, email: { recipients: ['old@example.org'], enabled: true, summaryHourUtc: 7 } });
    assert.ok(first.core.store.getMeta('settings').email, 'the legacy group is stored');
    await first.core.stop();
    const second = await open(t, { directory: first.directory });
    t.after(() => second.core.stop());
    assert.equal('email' in (await second.call('security_monitor_settings_get')).settings, false);
    assert.equal('email' in second.core.processor.settings, false);
    await second.call('security_monitor_settings_update', { learningWindowHours: 2 });
    assert.equal('email' in second.core.store.getMeta('settings'), false);
    assert.equal(second.core.processor.settings.learningWindowHours, 2);
});

test('findings: the list, one finding and an update carry no e-mail delivery state, even when the row still has one', async (t) => {
    const { core, call } = await open(t);
    t.after(() => core.stop());
    const { id } = core.store.upsertFinding({ agent: AGENT, rule: 'R3', key: 'k', severity: 'medium', title: 'T', at: 1000 });
    core.store.setFindingField(id, 'email', { state: 'sent' });
    assert.deepEqual(core.store.getFinding(id).email, { state: 'sent' }, 'the column is kept');
    const listed = (await call('security_monitor_findings_list', {})).findings[0];
    assert.equal('email' in listed, false);
    assert.equal('email' in (await call('security_monitor_finding_get', { id })).finding, false);
    assert.equal('email' in (await call('security_monitor_finding_update', { id, action: 'note', note: 'x' })).finding, false);
    // `notifyAt` is the notifier's own state (when a finding is news again): the column and the store keep it, no tool shows it.
    assert.equal(core.store.raiseFindingSeverity(id, 'high'), true);
    assert.equal(typeof core.store.getFinding(id).notifyAt, 'number', 'the store still keeps notify_at');
    for (const answer of [(await call('security_monitor_findings_list', {})).findings[0], (await call('security_monitor_finding_get', { id })).finding, (await call('security_monitor_finding_update', { id, action: 'note', note: 'y' })).finding]) {
        assert.equal('notifyAt' in answer, false);
    }
});

// ----- the page contract -----

test('the page contract: the status has no e-mail field and carries openFindings as non-negative integers; the settings patch has no e-mail group', () => {
    const status = normalizeStatus({ status: { stream: { connected: true, ageMs: 1 }, email: { state: 'not_connected' }, notifier: { counts: {} }, openFindings: { high: 3, medium: 2, low: 1 } } });
    assert.equal('email' in status || 'notifier' in status, false);
    assert.deepEqual(status.openFindings, { high: 3, medium: 2, low: 1 });
    for (const bad of [undefined, null, 'x', [], { high: -1, medium: 1.5, low: '4' }, { high: '<b>3</b>', medium: Number.NaN, low: Infinity }]) {
        assert.deepEqual(normalizeStatus({ status: { openFindings: bad } }).openFindings, { high: 0, medium: 0, low: 0 }, JSON.stringify(bad));
    }
    assert.equal('email' in normalizeFinding({ id: 'f', email: { state: 'sent' } }), false);
    const patch = settingsPatch({ aiModel: '', recipients: ['a@b.com'], emailEnabled: true, summaryHourUtc: 7, learningWindowHours: 24, retention: {}, knownBad: [] });
    assert.deepEqual(Object.keys(patch).sort(), ['ai', 'knownBad', 'learningWindowHours', 'retention']);
});

test('the health banner ignores an e-mail state that an older monitor still sends', () => {
    const status = normalizeStatus({ status: { stream: { connected: true, ageMs: 1 }, email: { state: 'allowance_exhausted' }, storage: {}, deployment: { supported: true } } });
    assert.deepEqual(healthConditions(status, { now: 1, fetchedAt: 1 }), []);
});

test('the page template has no e-mail control and no e-mail wording; the settings view reads no e-mail role', () => {
    const html = read(path.join(pageDir, 'security-monitor-page.html'));
    assert.doesNotMatch(html, /settings-recipients|settings-email|settings-summary-hour|Email alerts|recipients|summary hour/i);
    for (const file of fs.readdirSync(pageDir).filter((name) => name.endsWith('.js'))) {
        assert.doesNotMatch(read(path.join(pageDir, file)), /settings-recipients|settings-email|settings-summary-hour|emailEnabled|summaryHourUtc|parseRecipients|emailCondition/, file);
    }
});

test('the finding detail has no Email section, even for a finding that still carries an e-mail state', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article' });
    const view = new SecurityMonitorFindings(root, {
        callMonitor: async () => ({ ok: true, findings: [{ ...finding(), email: { state: 'sent' } }] }),
        disable: async () => ({}), schedule: () => 0, unschedule: () => {},
    });
    view.initialize();
    await view.load();
    view.open('f-1');
    const detail = root.byRole('finding-detail');
    assert.ok(detail.find((element) => element.dataset.section === 'overview'), 'the detail is drawn');
    assert.equal(detail.find((element) => element.dataset.section === 'email'), null);
    assert.doesNotMatch(detail.textContent, /email|e-mail/i);
});

// ----- the Findings tab: open first, High first, High distinct -----

test('the Findings tab starts on open findings, lists High before Medium before Low, and marks only High rows', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article' });
    const asked = [];
    const items = [
        finding({ id: 'low', severity: 'low', lastAt: '2026-12-11T12:00:00Z' }),
        finding({ id: 'high-old', severity: 'high', lastAt: '2026-12-11T09:00:00Z' }),
        finding({ id: 'medium', severity: 'medium', lastAt: '2026-12-11T12:00:00Z' }),
        finding({ id: 'high-new', severity: 'high', lastAt: '2026-12-11T11:00:00Z' }),
    ];
    const view = new SecurityMonitorFindings(root, {
        callMonitor: async (name, args) => { asked.push(args); return { ok: true, findings: items.filter((item) => item.status === args.status) }; },
        disable: async () => ({}), schedule: () => 0, unschedule: () => {},
    });
    view.initialize();
    assert.equal(view.filter, 'open');
    const pressed = root.byRole('findings-filters').children.find((button) => button.getAttribute('aria-pressed') === 'true');
    assert.equal(pressed.textContent, 'Open');
    await view.load();
    assert.equal(asked[0].status, 'open');
    const rows = root.byRole('findings-rows').children;
    assert.deepEqual(rows.map((row) => row.dataset.findingId), ['high-new', 'high-old', 'medium', 'low']);
    assert.deepEqual(rows.map((row) => row.className.split(' ').includes('sm-row-high')), [true, true, false, false]);
    assert.match(read(path.join(pageDir, 'security-monitor-page.css')), /\.sm-row-high[^{]*\{[^}]*var\(--danger\)/);
});

// ----- the alert indicator on the account-menu entry -----

function fakeEnv({ visibility = 'visible', answer = { ok: true, status: { openFindings: { high: 3, medium: 1, low: 0 } } } } = {}) {
    const timers = new Map();
    let nextTimer = 1;
    let clock = 1_000_000;
    const listeners = new Map();
    const document = {
        visibilityState: visibility,
        addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
        removeEventListener(name, listener) { listeners.set(name, (listeners.get(name) || []).filter((item) => item !== listener)); },
    };
    const calls = [];
    const env = {
        timers, listeners, document, calls, answer,
        now: () => clock,
        advance(ms) { clock += ms; },
        async setVisibility(state) {
            document.visibilityState = state;
            for (const listener of listeners.get('visibilitychange') || []) listener({});
            await flush();
        },
        // Runs the oldest scheduled timer, as the browser would.
        async fire() {
            const [id, timer] = [...timers.entries()][0];
            timers.delete(id);
            await timer.fn();
            await flush();
        },
    };
    env.options = {
        document,
        now: env.now,
        schedule: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
        unschedule: (id) => { timers.delete(id); },
        callMonitor: async (name, args) => {
            calls.push([name, args]);
            if (env.answer instanceof Error) throw env.answer;
            return env.answer;
        },
    };
    return env;
}

function buttonFor(env, user = { roles: ['admin'] }) {
    globalThis.assistOS = { user };
    const element = new Element('div');
    const badge = new Element('span');
    badge.dataset.role = 'alert-count';
    badge.hidden = true;
    element.append(badge);
    const button = new SecurityMonitorButton(element, () => {}, env.options);
    return { button, element, badge };
}

function withUser(t) {
    const previous = globalThis.assistOS;
    t.after(() => { if (previous === undefined) delete globalThis.assistOS; else globalThis.assistOS = previous; });
}

test('the entry shows the number of open High findings as plain text, from security_monitor_status_get', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    const { button, badge } = buttonFor(env);
    t.after(() => button.afterUnload());
    button.afterRender();
    await flush();
    assert.deepEqual(env.calls, [['security_monitor_status_get', {}]]);
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, '3 High');
    assert.equal(badge.children.length, 0, 'text only: no child elements');
    // A render of the host again (the template is drawn again) keeps the indicator and makes no second call.
    button.afterRender();
    await flush();
    assert.equal(badge.textContent, '3 High');
    assert.equal(env.calls.length, 1);
});

test('the indicator is empty for zero, for values that are not counts and for a failed call, and a failure raises no error', async (t) => {
    withUser(t);
    installDocument(t);
    for (const answer of [
        { ok: true, status: { openFindings: { high: 0, medium: 4, low: 2 } } },
        { ok: true, status: { openFindings: { high: '<img src=x onerror=alert(1)>' } } },
        { ok: true, status: {} },
        new Error('HTTP 503'),
    ]) {
        const env = fakeEnv({ answer });
        const { button, badge } = buttonFor(env);
        button.afterRender();
        await flush();
        assert.equal(env.calls.length, 1);
        assert.equal(badge.textContent, '', JSON.stringify(answer));
        assert.equal(badge.hidden, true);
        button.afterUnload();
    }
    // A count that was shown goes away when the next answer fails.
    const env = fakeEnv();
    const { button, badge } = buttonFor(env);
    button.afterRender();
    await flush();
    assert.equal(badge.textContent, '3 High');
    env.answer = new Error('no answer');
    env.advance(60_000);
    await env.fire();
    assert.equal(env.calls.length, 2);
    assert.equal(badge.textContent, '');
    assert.equal(badge.hidden, true);
    button.afterUnload();
});

test('a user who is not an administrator makes no call and starts no timer or listener', async (t) => {
    withUser(t);
    installDocument(t);
    for (const user of [{ roles: ['user'] }, { roles: ['admin', 'guest'] }, { username: 'alice' }, null]) {
        const env = fakeEnv();
        const { button, element } = buttonFor(env, user);
        button.afterRender();
        await flush();
        assert.equal(element.hidden, true);
        assert.equal(env.calls.length, 0);
        assert.equal(env.timers.size, 0);
        assert.equal((env.listeners.get('visibilitychange') || []).length, 0);
    }
});

test('it refreshes about once a minute while the page is visible and does not poll while it is hidden', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    const { button } = buttonFor(env);
    button.afterRender();
    await flush();
    assert.equal(env.calls.length, 1);
    assert.deepEqual([...env.timers.values()].map((timer) => timer.ms), [60_000]);
    env.advance(60_000);
    await env.fire();
    assert.equal(env.calls.length, 2, 'the next refresh a minute later');
    assert.deepEqual([...env.timers.values()].map((timer) => timer.ms), [60_000]);
    // The page is hidden: the timer is dropped and nothing is asked.
    await env.setVisibility('hidden');
    assert.equal(env.timers.size, 0, 'no timer while hidden');
    env.advance(10 * 60_000);
    await flush();
    assert.equal(env.calls.length, 2, 'no call while hidden');
    // It becomes visible after a long time: one call at once, and the minute starts again.
    await env.setVisibility('visible');
    assert.equal(env.calls.length, 3);
    assert.deepEqual([...env.timers.values()].map((timer) => timer.ms), [60_000]);
    button.afterUnload();
});

test('a timer that fires after the page became hidden asks nothing and schedules nothing', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    const { button } = buttonFor(env);
    button.afterRender();
    await flush();
    const [timer] = [...env.timers.values()];
    // The browser ran the timer, and the page was hidden before the callback looked.
    env.timers.clear();
    env.document.visibilityState = 'hidden';
    env.advance(60_000);
    await timer.fn();
    await flush();
    assert.equal(env.calls.length, 1);
    assert.equal(env.timers.size, 0, 'no new timer');
    button.afterUnload();
});

test('flipping between hidden and visible cannot beat one call a minute, and a failed or running call counts as an attempt', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv({ answer: new Error('HTTP 503') });
    const { button } = buttonFor(env);
    button.afterRender();
    await flush();
    assert.equal(env.calls.length, 1, 'the first call failed');
    for (let flip = 0; flip < 5; flip += 1) {
        env.advance(5_000);
        await env.setVisibility('hidden');
        env.advance(5_000);
        await env.setVisibility('visible');
    }
    assert.equal(env.calls.length, 1, 'ten seconds per flip, fifty in all: still the one call');
    env.advance(20_000);
    await env.setVisibility('hidden');
    await env.setVisibility('visible');
    assert.equal(env.calls.length, 2, 'a minute after the attempt a visible page asks again');
    assert.ok(env.timers.size <= 1, 'one timer at most');
    button.afterUnload();
});

test('a call that is still running is not repeated', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    let release;
    env.options.callMonitor = (name, args) => { env.calls.push([name, args]); return new Promise((resolve) => { release = () => resolve(env.answer); }); };
    const { button, badge } = buttonFor(env);
    button.afterRender();
    await flush();
    env.advance(120_000);
    await env.setVisibility('hidden');
    await env.setVisibility('visible');
    assert.equal(env.calls.length, 1, 'the first call is still out');
    assert.deepEqual([...env.timers.values()].map((timer) => timer.ms), [60_000], 'the next wake-up is a full minute away while the call is out');
    // A call that hangs for good: every timer that fires finds it still out, and each next wake-up is a full minute, never a 1 s loop.
    for (let round = 0; round < 5; round += 1) {
        env.advance(70_000);
        await env.fire();
        assert.deepEqual([...env.timers.values()].map((timer) => timer.ms), [60_000], `round ${round}`);
    }
    assert.equal(env.calls.length, 1, 'still the one call');
    release();
    await flush();
    assert.equal(badge.textContent, '3 High');
    button.afterUnload();
});

test('unloading the entry drops its timer and listener, and a late answer is not drawn', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    let release;
    env.options.callMonitor = (name, args) => { env.calls.push([name, args]); return new Promise((resolve) => { release = () => resolve(env.answer); }); };
    const { button, badge } = buttonFor(env);
    button.afterRender();
    await flush();
    assert.equal((env.listeners.get('visibilitychange') || []).length, 1);
    button.afterUnload();
    assert.equal(env.timers.size, 0);
    assert.equal((env.listeners.get('visibilitychange') || []).length, 0);
    release();
    await flush();
    assert.equal(badge.textContent, '', 'nothing is drawn after the unload');
    env.advance(120_000);
    await env.setVisibility('visible');
    assert.equal(env.calls.length, 1);
});

test('the entry template has a plain-text count slot, and its style uses the Explorer danger token', () => {
    const html = read(path.join(pluginDir, 'security-monitor-button.html'));
    assert.match(html, /data-role="alert-count"/);
    assert.match(read(path.join(pluginDir, 'security-monitor-button.css')), /alert-count[^{]*\{[^}]*var\(--danger\)/);
});

test('unloading is final: a render after the unload, or of a detached host, starts no call, timer or listener', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    const { button } = buttonFor(env);
    button.afterUnload();
    button.afterRender();
    await flush();
    assert.deepEqual([env.calls.length, env.timers.size, (env.listeners.get('visibilitychange') || []).length], [0, 0, 0]);
    const detached = fakeEnv();
    const second = buttonFor(detached);
    second.element.isConnected = false;
    second.button.afterRender();
    await flush();
    assert.deepEqual([detached.calls.length, detached.timers.size, (detached.listeners.get('visibilitychange') || []).length], [0, 0, 0]);
});

// The default call, through the page's real api module (Explorer's two helpers stubbed) and a stand-in for the agent client.
function withClient(t, callTool) {
    const previous = globalThis.window;
    const alerts = [];
    const resets = [];
    globalThis.window = {
        alert: (message) => alerts.push(message),
        webSkel: { appServices: { getClient: (agent) => (agent === 'securityMonitorAgent' ? { callTool } : null), resetClient: (agent) => resets.push(agent) } },
    };
    t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
    return { alerts, resets };
}

test('the default call reads the status through the agent client as a tool result, and shows the High count', async (t) => {
    withUser(t);
    installDocument(t);
    const asked = [];
    withClient(t, async (name, args) => { asked.push([name, args]); return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: { stream: { connected: true }, openFindings: { high: 2, medium: 0, low: 0 } } }) }] }; });
    const env = fakeEnv();
    delete env.options.callMonitor;
    const { button, badge } = buttonFor(env);
    t.after(() => button.afterUnload());
    button.afterRender();
    for (let tick = 0; tick < 10 && !badge.textContent; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(asked, [['security_monitor_status_get', {}]]);
    assert.equal(badge.textContent, '2 High');
});

test('a lapsed session or any other failure of the default call raises no alert and no redirect, and leaves the indicator empty', async (t) => {
    withUser(t);
    installDocument(t);
    const failures = [
        Object.assign(new Error('not_authenticated'), { payload: { error: 'not_authenticated', login: '/auth/login' } }),
        new Error('HTTP 503'),
        { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'access_denied' }) }] },
    ];
    for (const failure of failures) {
        const { alerts, resets } = withClient(t, async () => { if (failure instanceof Error) throw failure; return failure; });
        const env = fakeEnv();
        delete env.options.callMonitor;
        const { button, badge } = buttonFor(env);
        button.afterRender();
        for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
        assert.equal(badge.textContent, '', String(failure?.message || 'tool refusal'));
        assert.deepEqual(alerts, [], 'no alert');
        assert.deepEqual(resets, [], 'no client reset for these');
        button.afterUnload();
    }
});

test('a stale browser proof resets the client for the next attempt and is not retried at once', async (t) => {
    withUser(t);
    installDocument(t);
    let calls = 0;
    const { resets } = withClient(t, async () => { calls += 1; throw new Error('browser_csrf_invalid'); });
    const env = fakeEnv();
    delete env.options.callMonitor;
    const { button, badge } = buttonFor(env);
    button.afterRender();
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, 'one call, no retry loop');
    assert.deepEqual(resets, ['securityMonitorAgent']);
    assert.equal(badge.textContent, '');
    button.afterUnload();
});

test('the entry shows again when the user becomes an administrator in the same page life, and hides again when not', async (t) => {
    withUser(t);
    installDocument(t);
    const env = fakeEnv();
    const { button, element } = buttonFor(env, { roles: ['user'] });
    button.afterRender();
    await flush();
    assert.equal(element.hidden, true);
    assert.equal(env.calls.length, 0);
    globalThis.assistOS = { user: { roles: ['admin'] } };
    button.afterRender();
    await flush();
    assert.equal(element.hidden, false, 'shown again for an administrator');
    assert.equal(env.calls.length, 1);
    globalThis.assistOS = { user: { roles: ['user'] } };
    button.afterRender();
    assert.equal(element.hidden, true);
    assert.equal(env.timers.size, 0, 'no timer for a user who is not an administrator');
    button.afterUnload();
});

test('the Explorer path-info header declares #fileExpAccountIndicators outside #accountMenu, and SecurityMonitorButton shows an always-visible N High indicator only for administrators', async (t) => {
    const fileExpHtml = read(path.join(agentRoot, '..', 'explorer', 'web-components', 'pages', 'file-exp', 'file-exp.html'));
    assert.match(fileExpHtml, /class="path-info-actions"[\s\S]*id="fileExpAccountIndicators"[\s\S]*id="accountMenuButton"/, '#fileExpAccountIndicators must sit in .path-info-actions outside #accountMenu');
    withUser(t);
    const created = installDocument(t);
    assert.ok(Array.isArray(created));
    const slot = new Element('div');
    const env = fakeEnv();
    env.options.indicatorSlot = slot;
    env.document.createElement = (tag) => globalThis.document.createElement(tag);
    env.document.getElementById = (id) => (id === 'fileExpAccountIndicators' ? slot : null);

    // Non-admin never creates a header indicator.
    const nonAdmin = buttonFor(env, { roles: ['user'] });
    nonAdmin.button.afterRender();
    await flush();
    assert.equal(slot.children.length, 0, 'non-administrator leaves #fileExpAccountIndicators empty');
    nonAdmin.button.afterUnload();

    // Admin sees an always-visible indicator with "3 High", updated to 0/hidden on zero or failure, and removed on demotion/unload.
    const opened = [];
    const { button } = buttonFor(env, { roles: ['admin'] });
    button.openPage = () => { opened.push(true); };
    t.after(() => button.afterUnload());
    button.afterRender();
    await flush();
    const indicator = slot.byRole('security-monitor-alert-indicator');
    assert.ok(indicator, 'header indicator button created in #fileExpAccountIndicators');
    assert.equal(indicator.hidden, false);
    const countSpan = indicator.byRole('alert-count');
    assert.ok(countSpan, 'indicator holds plain-text alert-count span');
    assert.equal(countSpan.textContent, '3 High');
    assert.equal(countSpan.children.length, 0);
    await indicator.click();
    assert.equal(opened.length, 1, 'clicking the header indicator opens the Security monitor page');

    env.answer = { ok: true, status: { openFindings: { high: 0, medium: 1, low: 0 } } };
    env.advance(60_000);
    await env.fire();
    assert.equal(indicator.hidden, true, 'zero High findings hides the header indicator');
    assert.equal(countSpan.textContent, '');

    env.answer = { ok: true, status: { openFindings: { high: 2, medium: 0, low: 0 } } };
    env.advance(60_000);
    await env.fire();
    assert.equal(indicator.hidden, false);
    assert.equal(countSpan.textContent, '2 High');

    globalThis.assistOS = { user: { roles: ['user'] } };
    button.afterRender();
    assert.equal(slot.byRole('security-monitor-alert-indicator'), null, 'demotion removes the header indicator');

    globalThis.assistOS = { user: { roles: ['admin'] } };
    button.afterRender();
    await flush();
    assert.ok(slot.byRole('security-monitor-alert-indicator'));
    button.afterUnload();
    assert.equal(slot.byRole('security-monitor-alert-indicator'), null, 'unload removes the header indicator');
});

test('UI: dark theme preserves danger red on the always-visible N High header indicator', () => {
    const css = fs.readFileSync(new URL('../../explorer/web-components/pages/file-exp/file-exp.css', import.meta.url), 'utf8');
    const darkMenuIndex = css.indexOf(':root.theme-dark .path-info-menu-button');
    assert.ok(darkMenuIndex >= 0, 'dark theme path-info-menu-button rule exists');
    const overrideMatch = /:root\.theme-dark\s+\.path-info-menu-button\.security-monitor-header-alert[\s\S]*?\{([^}]*)\}/.exec(css.slice(darkMenuIndex));
    assert.ok(overrideMatch, 'dark theme override for .path-info-menu-button.security-monitor-header-alert must follow the generic dark menu button rule');
    assert.match(overrideMatch[0], /:root\.theme-dark\s+\.path-info-menu-button\.security-monitor-header-alert:hover/);
    assert.match(overrideMatch[1], /border-color:\s*var\(--danger\)\s*;/);
    assert.match(overrideMatch[1], /color:\s*var\(--danger\)\s*;/);
});

test('settings: an empty string and null both turn the AI off, and a model needs an explicit robot and coding agent', async (t) => {
    const { core, call } = await open(t, { aiAdapters: catalog });
    t.after(() => core.stop());
    assert.equal((await call('security_monitor_settings_update', { ai: target })).settings.ai.model, target.model);
    assert.equal((await call('security_monitor_settings_update', { ai: { model: '' } })).settings.ai.model, null, 'the page\'s "off"');
    await call('security_monitor_settings_update', { ai: target });
    assert.equal((await call('security_monitor_settings_update', { ai: { model: null } })).settings.ai.model, null, 'an older caller\'s "off"');
    for (const model of ['plain-name', 'a b', 5]) {
        await assert.rejects(call('security_monitor_settings_update', { ai: { model } }), { code: 'invalid_settings' }, String(model));
    }
});
