// Review fix batch 1, PAGE slice: one test for each finding that failed on the candidate `3fae0cd5`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SecurityMonitorAgents } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-agents.js';
import { SecurityMonitorHealth } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-health.js';
import { SecurityMonitorPrograms } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-programs.js';
import { SecurityMonitorSettings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-settings.js';
import { args, normalizeStatus } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { healthConditions, parsePositiveInteger } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { runStop } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-stop.js';
import { finding as findingFixture, deferred, flush, installDocument, makeRoot } from './pageFakeDom.mjs';
import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';

const pageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'IDE-plugins', 'security-monitor', 'components', 'security-monitor-page');
const template = fs.readFileSync(path.join(pageDir, 'security-monitor-page.html'), 'utf8');

// The page's api module imports Explorer's own modules by absolute URL path, which Node cannot resolve. These stand-ins
// keep the two functions callMonitor depends on as Explorer has them (explorerApi.js `ensureSuccess`, `parseToolResult`).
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
export async function callAgentTool(agent, name, args) { return globalThis.__smCall(agent, name, args); }
`;
const AUTH_STUB = 'export async function fetchMarketplaceProof() { return { header: "x", csrfToken: "y" }; }';
registerHooks({
    resolve(specifier, context, nextResolve) {
        const stub = { '/explorer/services/infrastructure/explorerApi.js': EXPLORER_API_STUB, '/explorer/services/infrastructure/authApi.js': AUTH_STUB }[specifier];
        if (stub) return { url: `data:text/javascript;base64,${Buffer.from(stub).toString('base64')}`, shortCircuit: true };
        return nextResolve(specifier, context);
    },
});
const { SecurityMonitorPage } = await import(pathToFileURL(path.join(pageDir, 'security-monitor-page.js')).href);
const { callMonitor } = await import(pathToFileURL(path.join(pageDir, 'security-monitor-api.js')).href);

// P1: DS004 `isConnected` / unloaded guard.
function pageUnderTest(t, { connected = true } = {}) {
    installDocument(t);
    globalThis.__smCall = async () => ({ json: { ok: true, status: {}, findings: [], agents: [] } });
    const root = makeRoot({ status: 'div', 'health-banner': 'div' });
    root.isConnected = connected;
    const page = new SecurityMonitorPage(root, () => {});
    const started = [];
    const shown = [];
    page.health.start = () => started.push('health');
    page.showTab = async (tab) => { shown.push(tab); };
    t.after(() => { delete globalThis.__smCall; page.health.stop(); page.findings.deactivate(); });
    return { page, started, shown };
}

test('P1: afterRender after afterUnload starts no timer and loads nothing', (t) => {
    const { page, started, shown } = pageUnderTest(t);
    page.afterUnload();
    page.afterRender();
    assert.deepEqual([started, shown], [[], []]);
});

test('P1: afterRender of a detached host starts no timer and loads nothing', (t) => {
    const { page, started, shown } = pageUnderTest(t, { connected: false });
    page.afterRender();
    assert.deepEqual([started, shown], [[], []]);
});

test('P1 control: a connected, loaded page still starts its health poll and opens the Findings tab', (t) => {
    const { page, started, shown } = pageUnderTest(t);
    page.afterRender();
    assert.deepEqual([started, shown], [['health'], ['findings']]);
});

// M1
test('M1: the latest coverage gap is the newest one, whichever order the monitor lists them in', () => {
    const newest = { from: '2026-12-11T10:00:00Z', to: '2026-12-11T10:05:00Z', reason: 'new' };
    const oldest = { from: '2026-12-10T10:00:00Z', to: '2026-12-10T10:05:00Z', reason: 'old' };
    for (const gaps of [[newest, oldest], [oldest, newest]]) {
        const status = normalizeStatus({ stream: { connected: true, ageMs: 10 }, coverage: { degraded: true, gaps } });
        const coverage = healthConditions(status, { now: 1, fetchedAt: 1 }).find((condition) => condition.id === 'coverage');
        assert.match(coverage.text, /2026-12-11 10:00:00 UTC to 2026-12-11 10:05:00 UTC \(new\)/);
    }
});

// M2
function manyPrograms(count) {
    return Array.from({ length: count }, (_, index) => ({ key: `k${index}`, name: `prog-${index}`, exePath: `/bin/p${index}`, exeSha256: 'a'.repeat(64), firstSeenAt: 1, lastSeenAt: 2 }));
}

function programsView(t, { total = 450, onCall } = {}) {
    installDocument(t);
    const root = makeRoot({ 'programs-agent': 'select', 'programs-rows': 'tbody', 'programs-empty': 'p', 'programs-pager': 'div' });
    const calls = [];
    let all = manyPrograms(total);
    const view = new SecurityMonitorPrograms(root, {
        callMonitor: async (name, input) => {
            calls.push([name, input]);
            if (onCall) await onCall(name, input);
            if (name === 'security_monitor_program_remove') { all = all.filter((entry) => entry.key !== input.key); return { ok: true }; }
            return { ok: true, programs: all.slice(input.offset ?? 0, (input.offset ?? 0) + (input.limit ?? 500)), total: all.length };
        },
    });
    view.initialize();
    view.setAgents([{ agent: 'AchillesIDE/roboWorkAgent', isPloinky: false }, { agent: 'ploinky', isPloinky: true }]);
    return { view, root, calls, rows: root.byRole('programs-rows'), pager: root.byRole('programs-pager') };
}

test('M2: the Programs tab pages through limit/offset and shows the total, not only the first 500', async (t) => {
    const env = programsView(t);
    await env.view.load();
    const lists = () => env.calls.filter(([name]) => name === 'security_monitor_programs_list').map(([, input]) => input);
    assert.deepEqual(lists()[0], { agent: 'AchillesIDE/roboWorkAgent', limit: 200, offset: 0 });
    assert.equal(env.rows.children.length, 200);
    assert.match(env.pager.textContent, /1.200 of 450/);
    await env.pager.byText('button', 'Next').click();
    await flush();
    assert.deepEqual(lists()[1], { agent: 'AchillesIDE/roboWorkAgent', limit: 200, offset: 200 });
    assert.equal(env.rows.children[0].dataset.programKey, 'k200');
    await env.pager.byText('button', 'Next').click();
    await flush();
    assert.equal(env.rows.children.length, 50);
    assert.match(env.pager.textContent, /401.450 of 450/);
    assert.equal(env.pager.byText('button', 'Next').disabled, true, 'no page after the last');
    await env.pager.byText('button', 'Previous').click();
    await flush();
    assert.equal(lists().at(-1).offset, 200);
});

test('M2: removing the last entry of the last page moves back to a page that exists', async (t) => {
    const env = programsView(t, { total: 201 });
    await env.view.load();
    await env.pager.byText('button', 'Next').click();
    await flush();
    assert.equal(env.rows.children.length, 1);
    await env.rows.children[0].byText('button', 'Remove').click();
    await env.rows.children[0].byText('button', 'Confirm: remove').click();
    await flush();
    assert.equal(env.rows.children.length, 200, 'the previous page is shown, not an empty one');
    assert.match(env.pager.textContent, /1.200 of 200/);
});

// M3
test('M3: Ploinky\'s own programs can be chosen on the Programs tab', (t) => {
    const env = programsView(t);
    assert.deepEqual(env.root.byRole('programs-agent').children.map((option) => option.value), ['AchillesIDE/roboWorkAgent', 'ploinky']);
});

function agentsView(t, agent = {}) {
    installDocument(t);
    const root = makeRoot({ 'agents-rows': 'tbody', 'agents-empty': 'p' });
    const calls = [];
    const rowsOf = [
        { agent: 'AchillesIDE/gitAgent', monitoring: { enabled: true }, mode: 'strict', exceptions: [], r6Enabled: false, learning: { state: 'learned' }, knownPrograms: 1, ...agent },
        { agent: 'ploinky', kind: 'ploinky', mode: 'strict', exceptions: ['R2'], r6Enabled: true, learning: { state: 'learned' }, knownPrograms: 40, lastSeenAt: 5 },
    ];
    const view = new SecurityMonitorAgents(root, {
        callMonitor: async (name, input) => { calls.push([name, input]); return name.endsWith('_list') ? { ok: true, agents: rowsOf } : { ok: true }; },
    });
    view.initialize();
    return { view, root, calls, rows: root.byRole('agents-rows'), row: (ref) => root.byRole('agents-rows').children.find((candidate) => candidate.dataset.agent === ref) };
}

test('M3: the Ploinky row offers exceptions and "Learn again", and still has no switch, no mode and no stop', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    const ploinky = env.row('ploinky');
    assert.equal(ploinky.byRole('switch'), null);
    assert.equal(ploinky.find((element) => element.tagName === 'select'), null, 'no mode');
    assert.deepEqual(ploinky.querySelectorAll('button').map((button) => button.textContent).sort(), ['Learn again', 'Save changes']);
    const boxes = ploinky.querySelectorAll('input');
    assert.equal(boxes.length, 19, 'the original 13 rules and six configurable resource alerts');
    assert.equal(boxes[1].checked, true, 'R2 is shown as the exception it is');
    boxes[3].checked = true;
    await boxes[3].fire('change');
    await ploinky.byText('button', 'Save changes').click();
    await flush();
    await env.row('ploinky').byText('button', 'Learn again').click();
    await flush();
    assert.deepEqual(env.calls.find(([name]) => name === 'security_monitor_agent_mode_set')[1], { agent: 'ploinky', exceptions: ['R2', 'R4'], r6Enabled: true });
    assert.deepEqual(env.calls.find(([name]) => name === 'security_monitor_agent_learn_again')[1], { agent: 'ploinky' });
});

// M4
test('M4: an R6 box the administrator unticked stays unticked when the row is drawn again, and saves as R6 on', async (t) => {
    const env = agentsView(t);
    await env.view.load();
    let git = env.row('AchillesIDE/gitAgent');
    const r6 = () => env.row('AchillesIDE/gitAgent').querySelectorAll('input')[5];
    assert.equal(r6().checked, true, 'R6 is off for this agent, so it is shown as an exception');
    r6().checked = false;
    await r6().fire('change');
    env.view.render();
    assert.equal(r6().checked, false, 'a redraw does not undo the unsaved choice');
    git = env.row('AchillesIDE/gitAgent');
    await git.byText('button', 'Save changes').click();
    await flush();
    const sent = env.calls.find(([name]) => name === 'security_monitor_agent_mode_set')[1];
    assert.deepEqual([sent.exceptions.includes('R6'), sent.r6Enabled], [false, true]);
});

// M5
function settingsView(t, updates) {
    installDocument(t);
    const root = makeRoot({
        'settings-ai-model': 'select', 'settings-ai-hint': 'p', 'settings-learning-minutes': 'input',
        'settings-retention': 'div', 'settings-known-bad': 'textarea', 'settings-private-home': 'div', 'settings-message': 'p', 'settings-save': 'button',
    });
    const view = new SecurityMonitorSettings(root, {
        callMonitor: async (name, input) => {
            if (name === 'security_monitor_settings_update') { updates.push(input); return { ok: true }; }
            if (name === 'security_monitor_ai_models_list') return { ok: true, models: [] };
            return { ok: true, settings: { ai: { model: null }, learningWindowHours: 24, retention: { recordsDays: 30, auditDays: 403 }, knownBad: [] } };
        },
    });
    view.initialize();
    view.setAgents([]);
    return { view, root };
}

test('M5: a retention period is bounded by the monitor\'s own 3650 days, the input says so, and the message names the field', async (t) => {
    const updates = [];
    const env = settingsView(t, updates);
    await env.view.load();
    const inputs = env.root.byRole('settings-retention').querySelectorAll('input');
    assert.deepEqual(inputs.map((input) => input.getAttribute('max')), ['3650', '3650']);
    inputs[1].value = '3651';
    await env.view.submit();
    assert.match(env.root.byRole('settings-message').textContent, /Audit trail \(days\) must be a whole number from 1 to 3650/);
    assert.deepEqual(updates, []);
    inputs[1].value = '3650';
    await env.view.submit();
    assert.equal(updates[0].retention.auditDays, 3650);
});

test('M5: a refusal from the monitor shows its message (which field failed), not only its code', async () => {
    const message = 'retention.recordsDays must be an integer between 1 and 3650.';
    const body = { ok: false, error: 'invalid_settings', message };
    // The Router hands the tool's JSON over as a result with the text of the answer.
    globalThis.__smCall = async () => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
    await assert.rejects(callMonitor('security_monitor_settings_update', {}), (error) => error.message === message && error.code === 'invalid_settings');
    // The same answer flagged as an error result carries the JSON as its text.
    globalThis.__smCall = async () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] });
    await assert.rejects(callMonitor('security_monitor_settings_update', {}), (error) => error.message === message);
    // A failure that is not the tool's own JSON keeps its text, and a stale proof is still retried.
    let calls = 0;
    globalThis.__smCall = async () => { calls += 1; return calls < 2 ? { isError: true, content: [{ type: 'text', text: 'browser_csrf_invalid' }] } : { json: { ok: true, value: 1 } }; };
    globalThis.window = { webSkel: { appServices: { resetClient() {} } } };
    assert.deepEqual(await callMonitor('security_monitor_status_get', {}), { ok: true, value: 1 });
    delete globalThis.window;
    delete globalThis.__smCall;
});

// M6
test('M6: the live region is written when a condition appears or goes, not every second for the counter', async (t) => {
    installDocument(t);
    const root = makeRoot({ 'health-banner': 'div', 'health-announcer': 'p' });
    const announcer = root.byRole('health-announcer');
    let writes = 0;
    let current = '';
    Object.defineProperty(announcer, 'textContent', { get: () => current, set: (value) => { writes += 1; current = String(value); } });
    let clock = 1_000_000;
    const view = new SecurityMonitorHealth(root, {
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true, ageMs: 20_000 } } }),
        now: () => clock, schedule: () => 0, unschedule: () => {},
    });
    view.initialize();
    await view.refresh();
    assert.equal(writes, 1, 'the stale stream is announced once');
    assert.match(current, /process stream is stale/);
    for (let second = 0; second < 5; second += 1) { clock += 1_000; view.render(); }
    assert.equal(writes, 1, 'the growing age is not announced');
    assert.match(root.byRole('health-banner').textContent, /25 seconds ago/, 'the banner still counts');
    view.callMonitor = async () => ({ ok: true, status: { stream: { connected: true, ageMs: 10 } } });
    await view.refresh();
    assert.equal(writes, 2, 'the end of the condition is announced');
    assert.equal(current, '');
});

test('M6: the template\'s banner is not itself a live region; a separate hidden announcer is', () => {
    const banner = /<div[^>]*data-role="health-banner"[^>]*>/.exec(template)[0];
    assert.doesNotMatch(banner, /aria-live|role="status"/);
    assert.match(template, /<p[^>]*data-role="health-announcer"[^>]*role="status"[^>]*aria-live="polite"|<p[^>]*aria-live="polite"[^>]*data-role="health-announcer"/);
});

// M7
test('M7: pressing "Confirm: remove" twice removes once', async (t) => {
    const gate = deferred();
    const env = programsView(t, { total: 3, onCall: async (name) => { if (name === 'security_monitor_program_remove') await gate.promise; } });
    await env.view.load();
    await env.rows.children[0].byText('button', 'Remove').click();
    const confirm = env.rows.children[0].byText('button', 'Confirm: remove');
    const first = confirm.click();
    const second = confirm.click();
    gate.resolve();
    await Promise.all([first, second]);
    await flush();
    assert.equal(env.calls.filter(([name]) => name === 'security_monitor_program_remove').length, 1);
});

// M8
test('M8: a 2xx answer that does not say ok:true is not recorded as "disabled"', async () => {
    for (const data of [{}, { ok: 'yes' }, { status: 'queued' }]) {
        const events = [];
        const finding = normalizeFinding(findingFixture());
        const requestId = 'c0acdc68-b779-45cc-94bf-bdcc8ee08ca4';
        const result = await runStop(finding, {
            callMonitor: async (_name, input) => {
                events.push(input);
                if (input.action === 'stop_requested') {
                    return { requestId, finding: { agent: finding.agent, stop: { requestId, target: finding.owner } } };
                }
                return { applied: true };
            },
            disable: async () => ({ status: 200, ok: true, data }),
        });
        assert.notEqual(result.outcome, 'disabled', JSON.stringify(data));
        assert.equal(result.outcome, 'no_answer', JSON.stringify(data));
        assert.equal(events.at(-1).outcome, 'no_answer');
    }
});

// Banner code `scan-coverage-degraded`
test('banner: degraded scan coverage is shown in plain text, from the scanner health or from a server banner code', () => {
    const base = { stream: { connected: true, ageMs: 10 } };
    for (const status of [
        { ...base, scanner: { state: 'ok', coverage: { degraded: true, reasons: ['queue-full'], counts: { 'queue-full': 3 } } } },
        { ...base, banners: [{ code: 'scan-coverage-degraded', severity: 'medium', message: 'x' }] },
    ]) {
        const conditions = healthConditions(normalizeStatus(status), { now: 1, fetchedAt: 1 });
        const coverage = conditions.find((condition) => condition.id === 'scan-coverage-degraded');
        assert.ok(coverage, JSON.stringify(status));
        assert.equal(coverage.level, 'warn');
        assert.match(coverage.text, /scan coverage is degraded/i);
    }
    const healthy = normalizeStatus({ ...base, scanner: { state: 'ok', coverage: { degraded: false, reasons: [], counts: {} } } });
    assert.deepEqual(healthConditions(healthy, { now: 1, fetchedAt: 1 }), []);
});

// Nits: tab semantics
test('tabs: every tab names its panel and every panel is a tabpanel named by its tab', () => {
    for (const tab of ['findings', 'agents', 'programs', 'settings']) {
        const button = new RegExp(`<button[^>]*data-tab="${tab}"[^>]*>`).exec(template)?.[0] || '';
        const panel = new RegExp(`<section[^>]*data-panel="${tab}"[^>]*>`).exec(template)?.[0] || '';
        const controls = /aria-controls="([^"]+)"/.exec(button)?.[1];
        const tabId = /\bid="([^"]+)"/.exec(button)?.[1];
        assert.ok(controls && tabId, `${tab} tab has aria-controls and id`);
        assert.match(panel, /role="tabpanel"/);
        assert.equal(/\bid="([^"]+)"/.exec(panel)?.[1], controls);
        assert.equal(/aria-labelledby="([^"]+)"/.exec(panel)?.[1], tabId);
    }
});
