import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { authInfoFromInvocation } from '../../../../shared/invocation-auth.mjs';
import { startRunner } from '../server/runner.mjs';
import { dispatchSecurityProbeTool } from '../tools/security_probe_tool.mjs';
import { SecurityProbeButton } from '../IDE-plugins/security-probe/security-probe-button.js';
import { callAgentQuietly, ProbeApiError } from '../IDE-plugins/security-probe/components/security-probe-page/security-probe-api.js';
import {
    PROBE_TOOLS,
    normalizeCatalog,
    normalizeBehaviorProfile,
    normalizeHistory,
    normalizeProbeStatus,
    normalizeStopAllResult,
    probeArgs,
} from '../IDE-plugins/security-probe/components/security-probe-page/security-probe-contract.js';
import { el } from '../IDE-plugins/security-probe/components/security-probe-page/security-probe-dom.js';
import {
    buildSuiteExportJson,
    buildSuiteExportMarkdown,
    effectivePolicyComparison,
    escapeMarkdownExportCell,
    launchReadiness,
    computeSuiteTotals,
    probeRow,
    runStageBreakdown,
    stopAllSummary,
} from '../IDE-plugins/security-probe/components/security-probe-page/security-probe-model.js';
import { SecurityProbePage } from '../IDE-plugins/security-probe/components/security-probe-page/security-probe-page.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const agentRoot = path.resolve(__dirname, '..');
const pluginRoot = path.join(agentRoot, 'IDE-plugins', 'security-probe');
const pageRoot = path.join(pluginRoot, 'components', 'security-probe-page');

class TextNode {
    constructor(text) {
        this.nodeType = 3;
        this.textContent = String(text);
    }
}

const elementParents = new WeakMap();

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toLowerCase();
        this.nodeType = 1;
        this.attributes = new Map();
        this.dataset = {};
        this.children = [];
        this.listeners = new Map();
        this.className = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.readOnly = false;
        this.selectedValue = '';
        this.ownText = '';
        this.isConnected = true;
        this.tabIndex = 0;
        this.focused = false;
        this.classList = {
            toggle: (name, force) => {
                const set = new Set(this.className.split(/\s+/).filter(Boolean));
                const next = force !== undefined ? force : !set.has(name);
                if (next) set.add(name);
                else set.delete(name);
                this.className = [...set].join(' ');
            },
        };
    }

    get textContent() {
        return this.children.length ? this.children.map((child) => child.textContent).join('') : this.ownText;
    }

    set textContent(value) {
        this.children = [];
        this.ownText = String(value);
    }

    get value() {
        return this.selectedValue;
    }

    set value(value) {
        this.selectedValue = String(value);
    }

    get innerHTML() {
        throw new Error('innerHTML is forbidden');
    }

    set innerHTML(_) {
        throw new Error('innerHTML is forbidden');
    }

    get outerHTML() {
        throw new Error('outerHTML is forbidden');
    }

    set outerHTML(_) {
        throw new Error('outerHTML is forbidden');
    }

    insertAdjacentHTML() {
        throw new Error('insertAdjacentHTML is forbidden');
    }

    focus() {
        this.focused = true;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    append(...nodes) {
        for (const node of nodes) {
            if (node && typeof node === 'object') elementParents.set(node, this);
        }
        this.children.push(...nodes);
        this.ownText = '';
    }

    replaceChildren(...nodes) {
        for (const child of this.children) {
            if (child && typeof child === 'object') elementParents.delete(child);
        }
        this.children = [];
        this.ownText = '';
        this.append(...nodes);
    }

    addEventListener(name, listener) {
        this.listeners.set(name, [...(this.listeners.get(name) || []), listener]);
    }

    removeEventListener(name, listener) {
        this.listeners.set(name, (this.listeners.get(name) || []).filter((fn) => fn !== listener));
    }

    async fire(name, event = {}) {
        for (const listener of this.listeners.get(name) || []) {
            await listener({ preventDefault() {}, target: this, ...event });
        }
    }

    click() {
        return this.disabled ? Promise.resolve() : this.fire('click');
    }

    get elements() {
        return this.children.flatMap((child) => (child.nodeType === 1 ? [child, ...child.elements] : []));
    }

    matches(selector) {
        const roleMatch = /^\[data-role="([^"]+)"\]$/.exec(selector);
        if (roleMatch) return this.dataset.role === roleMatch[1] || this.attributes.get('data-role') === roleMatch[1];
        const tabMatch = /^\[data-tab\]$/.test(selector);
        if (tabMatch) return Boolean(this.dataset.tab);
        const panelMatch = /^\[data-panel\]$/.test(selector);
        if (panelMatch) return Boolean(this.dataset.panel);
        return this.tagName === selector;
    }

    querySelector(selector) {
        return this.registry?.get(selector) || this.elements.find((element) => element.matches(selector)) || null;
    }

    querySelectorAll(selector) {
        if (this.registryList?.has(selector)) return this.registryList.get(selector);
        return this.elements.filter((element) => element.matches(selector));
    }
}

function installFakeDocument(t, { visibilityState = 'visible' } = {}) {
    const previous = globalThis.document;
    const listeners = new Map();
    const doc = {
        visibilityState,
        hidden: visibilityState === 'hidden',
        createElement: (tag) => new FakeElement(tag),
        createTextNode: (text) => new TextNode(text),
        addEventListener: (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]),
        removeEventListener: (name, fn) => listeners.set(name, (listeners.get(name) || []).filter((f) => f !== fn)),
        async dispatchEvent(name) {
            for (const fn of listeners.get(name) || []) await fn({ type: name });
        },
    };
    globalThis.document = doc;
    t.after(() => {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
    return doc;
}

function makePageRoot() {
    const root = new FakeElement('div');
    root.registry = new Map();
    root.registryList = new Map();

    const roles = {
        'mode-badge': 'span',
        'reload-btn': 'button',
        'stop-all-btn': 'button',
        'connection-banner': 'section',
        'connection-message': 'p',
        'retry-auth-btn': 'button',
        'stop-banner': 'section',
        'launcher-summary': 'div',
        'launcher-blockers': 'div',
        'launcher-filters': 'div',
        'filter-family': 'select',
        'filter-finding': 'select',
        'filter-control': 'select',
        'filter-mode': 'select',
        'scenario-rows': 'tbody',
        'scenario-empty': 'p',
        'active-run-id': 'span',
        'evaluate-run-btn': 'button',
        'run-stages': 'div',
        'run-evidence': 'article',
        'runs-rows': 'tbody',
        'runs-empty': 'p',
        'suite-mode': 'select',
        'suite-start-btn': 'button',
        'suite-scenarios': 'div',
        'suite-totals': 'div',
        'suite-rows': 'tbody',
        'suite-empty': 'p',
        'export-json-btn': 'button',
        'export-md-btn': 'button',
        'download-json-btn': 'button',
        'download-md-btn': 'button',
        'export-preview': 'textarea',
        'setup-fixture': 'div',
        'setup-journal': 'div',
        'setup-checklist': 'ol',
        'setup-policy': 'tbody',
        'setup-locks': 'section',
        status: 'div',
    };

    for (const [name, tag] of Object.entries(roles)) {
        const node = new FakeElement(tag);
        node.dataset.role = name;
        root.registry.set(`[data-role="${name}"]`, node);
        root.append(node);
    }

    const tabButtons = [];
    const tabPanels = [];
    for (const tabName of ['launcher', 'runs', 'suites', 'setup']) {
        const btn = new FakeElement('button');
        btn.dataset.tab = tabName;
        tabButtons.push(btn);
        const panel = new FakeElement('section');
        panel.dataset.panel = tabName;
        tabPanels.push(panel);
        root.append(btn, panel);
    }
    root.registryList.set('[data-tab]', tabButtons);
    root.registryList.set('[data-panel]', tabPanels);
    return { root, tabButtons, tabPanels };
}

function makeMemoryStorage() {
    const store = new Map();
    return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
    };
}

function makeManualScheduler() {
    let nextId = 1;
    const tasks = new Map();
    return {
        tasks,
        schedule(fn, ms) {
            const id = nextId++;
            tasks.set(id, { fn, ms });
            return id;
        },
        unschedule(id) {
            tasks.delete(id);
        },
        async runPending() {
            const entries = [...tasks.entries()];
            tasks.clear();
            for (const [, entry] of entries) await entry.fn();
        },
    };
}

async function flush() {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function sampleStatus(overrides = {}) {
    return {
        ok: true,
        status: {
            workspaceMode: 'disposable-test',
            modeValid: true,
            fixtureAdmitted: true,
            fixtureId: 'fix-box-1',
            boxId: 'box-99',
            workspacePath: '/tmp/disposable-box',
            generation: 'gen-7',
            imageDigest: 'sha256:abc',
            driverSignedKeyReady: true,
            limitsEnforced: true,
            limits: { cpus: 2, workerRssMiB: 512, maxChildren: 128, timeoutSeconds: 600 },
            quotas: { rootScratchMiB: 192, tmpScratchMiB: 192, dbVolumeMiB: 64, enforced: true, usedBytes: 1024, limitBytes: 67108864 },
            journalPending: false,
            cleanupPending: false,
            sourceRevision: 'rev-1',
            journal: {
                state: 'clean',
                recoveryOwner: 'driver-1',
                seedKeys: ['seed:home/secprobe_seed.sh'],
                policyEcho: { off: ['AchillesIDE/gitAgent'], scanPrivateHome: [], diskMetrics: [] },
            },
            ...overrides,
        },
    };
}

const SAMPLE_CATALOG = [
    {
        id: 'r2-temp-script',
        title: 'R2 temporary script',
        family: 'R2',
        expectedFinding: 'R2',
        controlType: 'positive',
        mode: 'live',
        keyClass: 'fresh',
        artifactRole: 'script',
        observationDeadlineSeconds: 30,
        completionPredicate: 'Post-launch R2 finding with matching script SHA-256.',
        evidenceRequirements: ['Contiguous Router stream', 'Script SHA-256 attribution'],
        cleanupObligations: ['Remove temporary run dirs', 'Zero child processes'],
        syntheticCoverageSummary: 'Live bounded temporary script workload.',
        presets: [{ id: 'small', label: 'Small (30s)', durationSeconds: 30, costSummary: '1 CPU, 64 MiB' }],
    },
    {
        id: 'r8-clean-control',
        title: 'R8 clean control script',
        family: 'R8',
        expectedFinding: 'clean',
        controlType: 'negative',
        mode: 'live',
        requiresScanner: true,
        keyClass: 'fresh',
        artifactRole: 'script',
        observationDeadlineSeconds: 30,
        completionPredicate: 'Scanner state ok with explicit clean outcome.',
        evidenceRequirements: ['Scanner state ok', 'Clean scan record'],
        cleanupObligations: ['Remove temporary run dirs'],
        syntheticCoverageSummary: 'Live clean control.',
        presets: [{ id: 'small', label: 'Small (30s)', durationSeconds: 30, costSummary: '1 CPU, 64 MiB' }],
    },
    {
        id: 'r10-synthetic-evasion',
        title: 'R10 remote shell synthetic',
        family: 'R10',
        expectedFinding: 'R10',
        controlType: 'positive',
        mode: 'offline',
        synthetic: true,
        keyClass: 'fresh',
        observationDeadlineSeconds: 5,
        completionPredicate: 'Offline evaluator emits R10.',
        evidenceRequirements: ['Inert signal fixture'],
        cleanupObligations: ['Isolated offline store discard'],
        syntheticCoverageSummary: 'Offline synthetic record only; never spawns worker.',
        presets: [{ id: 'offline', label: 'Offline record', durationSeconds: 1, costSummary: '0 live resources' }],
    },
];

function schemaViolations(schema, value, where = 'args') {
    const out = [];
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : null;
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
    if (types && !types.some((t) => t === actual || (t === 'number' && actual === 'integer'))) {
        return [`${where}: ${actual} is not ${types.join('|')}`];
    }
    if (schema.enum && !schema.enum.includes(value)) out.push(`${where}: invalid enum ${value}`);
    if (typeof value === 'string') {
        if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${where}: shorter than ${schema.minLength}`);
        if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${where}: longer than ${schema.maxLength}`);
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${where}: pattern mismatch`);
    }
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) out.push(`${where}: below ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) out.push(`${where}: above ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${where}: fewer than ${schema.minItems}`);
        if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${where}: more than ${schema.maxItems}`);
        if (schema.items) value.forEach((item, idx) => out.push(...schemaViolations(schema.items, item, `${where}[${idx}]`)));
    }
    if (actual === 'object') {
        const props = schema.properties || {};
        for (const req of schema.required || []) {
            if (!(req in value)) out.push(`${where}: missing required ${req}`);
        }
        for (const [k, v] of Object.entries(value)) {
            if (props[k]) out.push(...schemaViolations(props[k], v, `${where}.${k}`));
            else if (schema.additionalProperties === false) out.push(`${where}: unknown property ${k}`);
        }
    }
    return out;
}

test('T5.1: Menu button config matches contract, stays strictly idle with zero timers/calls, hides for non-admin, and opens #security-probe-page', async (t) => {
    installFakeDocument(t);
    const config = JSON.parse(await fs.readFile(path.join(pluginRoot, 'config.json'), 'utf8'));
    assert.equal(config.pluginCategory, 'application');
    assert.equal(config.id, 'security-probe');
    assert.equal(config.component, 'security-probe-button');
    assert.deepEqual(config.location, ['file-exp:account-menu']);
    assert.equal(config.label, 'Security probe');
    assert.equal(config.adminOnly, true);
    assert.equal(config.autoPin, false);
    assert.equal(config.dependencies[0].component, 'security-probe-page');
    assert.equal(config.dependencies[0].presenter, 'SecurityProbePage');

    const prevSetTimeout = globalThis.setTimeout;
    let timerCount = 0;
    globalThis.setTimeout = () => {
        timerCount += 1;
        throw new Error('Menu button must not schedule timers');
    };
    t.after(() => {
        globalThis.setTimeout = prevSetTimeout;
    });

    const opened = [];
    const hostEl = new FakeElement('div');
    const iconEl = new FakeElement('img');
    iconEl.className = 'action-menu-item-icon';
    hostEl.registry = new Map([['.action-menu-item-icon', iconEl]]);

    const mockWindow = {
        assistOS: { user: { id: 'u1', roles: ['viewer'] } },
        location: { href: 'https://localhost:8080/explorer.html#files' },
        open: (url, target, features) => opened.push({ url, target, features }),
    };

    const btn = new SecurityProbeButton(hostEl, () => {}, { window: mockWindow });
    btn.afterRender();
    assert.equal(hostEl.hidden, true, 'non-admin hides button');

    mockWindow.assistOS.user = { id: 'u2', roles: ['admin', 'guest'] };
    btn.afterRender();
    assert.equal(hostEl.hidden, true, 'guest+admin hides button');

    mockWindow.assistOS.user = { id: 'u3', roles: ['admin'] };
    btn.afterRender();
    assert.equal(hostEl.hidden, false, 'admin reveals button');
    btn.updateHostContext({ pluginIcon: './icon.svg' });
    assert.equal(iconEl.src, './icon.svg');
    btn.openPage();
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, 'https://localhost:8080/explorer.html#security-probe-page');
    assert.equal(timerCount, 0);
});

test('T5.2: Quiet direct client handles absent/disabled client without global alert or redirect', async (t) => {
    const doc = installFakeDocument(t);
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    let alerts = 0;
    const mockWindow = {
        location: { href: 'https://localhost/#security-probe-page', search: '', hash: '#security-probe-page' },
        alert: () => { alerts += 1; },
        addEventListener: () => {},
        removeEventListener: () => {},
    };

    await assert.rejects(
        () => callAgentQuietly('securityProbeAgent', PROBE_TOOLS.status, {}, { appServices: { getClient: () => null } }),
        (err) => err instanceof ProbeApiError && err.unavailable === true,
    );

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: mockWindow,
        location: mockWindow.location,
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: () => callAgentQuietly('securityProbeAgent', PROBE_TOOLS.status, {}, { appServices: { getClient: () => null } }),
        callMonitor: async () => ({ ok: true }),
    });

    page.afterRender();
    await flush();
    assert.equal(alerts, 0);
    assert.equal(mockWindow.location.href, 'https://localhost/#security-probe-page');
    assert.equal(root.querySelector('[data-role="connection-banner"]').hidden, false);
    assert.match(root.querySelector('[data-role="connection-message"]').textContent, /unavailable/i);
    assert.equal(scheduler.tasks.size, 0, 'polling stops when client is unavailable');
});

test('T5.3: Visibility-gated polling pauses while hidden and AbortController cancels stale requests on tab switch/unload', async (t) => {
    const doc = installFakeDocument(t, { visibilityState: 'hidden' });
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    const abortedSignals = [];
    let probeCalls = 0;

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (tool, _args, { signal }) => {
            probeCalls += 1;
            signal.addEventListener('abort', () => abortedSignals.push(tool));
            if (tool === PROBE_TOOLS.status) return sampleStatus();
            if (tool === PROBE_TOOLS.catalog) return { ok: true, scenarios: SAMPLE_CATALOG };
            return { ok: true, runs: [], suites: [] };
        },
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true }, scanner: { state: 'ok' } }, agents: [] }),
    });

    page.afterRender();
    await flush();
    assert.equal(probeCalls, 0, 'zero calls while document is hidden');
    assert.equal(scheduler.tasks.size, 0, 'zero timers while hidden');

    doc.visibilityState = 'visible';
    doc.hidden = false;
    await doc.dispatchEvent('visibilitychange');
    await flush();
    assert.ok(probeCalls >= 2, 'calls resume when visible');
    assert.equal(scheduler.tasks.size, 1, 'poll timer scheduled when visible');

    // Trigger overlapping tab switch while a request is pending.
    let releasePending;
    let blockFirstStatus = true;
    page.callProbe = (tool, _args, { signal }) => {
        signal.addEventListener('abort', () => abortedSignals.push(`pending:${tool}`));
        if (tool === PROBE_TOOLS.status && blockFirstStatus) {
            blockFirstStatus = false;
            return new Promise((resolve) => {
                releasePending = () => resolve(sampleStatus());
            });
        }
        if (tool === PROBE_TOOLS.status) return Promise.resolve(sampleStatus());
        return Promise.resolve({ ok: true, runs: [], suites: [] });
    };
    const firstSwitch = page.showTab('runs');
    await flush();
    await page.showTab('setup');
    releasePending?.();
    await firstSwitch;
    assert.ok(abortedSignals.includes(`pending:${PROBE_TOOLS.status}`), 'prior tab request aborted on navigation');

    doc.visibilityState = 'hidden';
    doc.hidden = true;
    await doc.dispatchEvent('visibilitychange');
    assert.equal(scheduler.tasks.size, 0, 'visibility hidden clears polling timer');
    page.afterUnload();
});

test('T5.4: Quiet 401/session-expired shows local banner with zero global alerts/redirects and resumes only on explicit retry', async (t) => {
    const doc = installFakeDocument(t);
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    let alerts = 0;
    let probeCalls = 0;
    let expired = true;

    const mockWindow = {
        alert: () => { alerts += 1; },
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    const mockLocation = { href: 'https://localhost/#security-probe-page', search: '', hash: '#security-probe-page' };

    const appServices = {
        getClient: () => ({
            callTool: async (name) => {
                probeCalls += 1;
                if (expired) {
                    const err = new Error('401 Unauthorized');
                    err.status = 401;
                    throw err;
                }
                if (name === PROBE_TOOLS.status) return sampleStatus();
                if (name === PROBE_TOOLS.catalog) return { ok: true, scenarios: SAMPLE_CATALOG };
                return { ok: true, status: { stream: { connected: true }, scanner: { state: 'ok' } }, agents: [] };
            },
        }),
    };

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: mockWindow,
        location: mockLocation,
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: (name, args, opts) => callAgentQuietly('securityProbeAgent', name, args, { ...opts, appServices }),
        callMonitor: (name, args, opts) => callAgentQuietly('securityMonitorAgent', name, args, { ...opts, appServices }),
    });

    page.afterRender();
    await flush();
    assert.equal(alerts, 0);
    assert.equal(mockLocation.href, 'https://localhost/#security-probe-page');
    assert.equal(page.authBlocked, true);
    assert.equal(root.querySelector('[data-role="connection-banner"]').hidden, false);
    assert.equal(scheduler.tasks.size, 0, 'no retry loop after 401');

    const countBeforeReload = probeCalls;
    page.reload();
    await flush();
    assert.equal(probeCalls, countBeforeReload, 'reload does not auto-retry while session is expired');

    expired = false;
    await root.querySelector('[data-role="retry-auth-btn"]').click();
    await flush();
    assert.equal(page.authBlocked, false);
    assert.equal(root.querySelector('[data-role="connection-banner"]').hidden, true);
    assert.ok(probeCalls > countBeforeReload, 'explicit user retry resumes reads');
    page.afterUnload();
});

test('T5.5: Reload resumes pending run by requestId/runId via history without calling run_start again', async (t) => {
    const doc = installFakeDocument(t);
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    const called = [];

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page?runId=r0123456789ab' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (tool, args) => {
            called.push([tool, args]);
            if (tool === PROBE_TOOLS.status) return sampleStatus();
            if (tool === PROBE_TOOLS.history) {
                return {
                    ok: true,
                    runs: [{
                        runId: 'r0123456789ab',
                        requestId: 'req-resume-1',
                        scenarioId: 'r2-temp-script',
                        stage: 'Awaiting evidence',
                        expected: 'R2',
                        actual: 'R2',
                        findingId: 'f-99',
                        verdict: 'DETECTED',
                        launch: { status: 'released', summary: 'Worker released' },
                        observation: { status: 'complete', summary: 'Stream observed child' },
                        evaluation: { status: 'verified', summary: 'Signed evidence matched' },
                        cleanup: { status: 'verified', summary: 'Dirs removed' },
                        cleanupVerified: true,
                    }],
                    suites: [],
                };
            }
            return { ok: true };
        },
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true }, scanner: { state: 'ok' } }, agents: [] }),
    });

    page.afterRender();
    await flush();
    assert.equal(page.activeTab, 'runs');
    assert.equal(called.some(([tool]) => tool === PROBE_TOOLS.runStart), false, 'must never relaunch on reload');
    const historyCall = called.find(([tool]) => tool === PROBE_TOOLS.history);
    assert.ok(historyCall);
    assert.equal(historyCall[1].runId, 'r0123456789ab');
    assert.equal(root.querySelector('[data-role="active-run-id"]').textContent, 'r0123456789ab');
    assert.equal(root.querySelector('[data-role="run-stages"]').children.length, 5, 'separates launch, observation, evaluation, verdict, cleanup');
    assert.match(root.querySelector('[data-role="run-evidence"]').textContent, /f-99/);
    assert.match(root.querySelector('[data-role="run-evidence"]').textContent, /#security-monitor-page/);
    page.afterUnload();
});

test('T5.6: Stop all invokes security_probe_stop_all and distinguishes cancellation accepted vs cleanup verified', async (t) => {
    const doc = installFakeDocument(t);
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    let verified = false;

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (tool) => {
            if (tool === PROBE_TOOLS.status) return sampleStatus();
            if (tool === PROBE_TOOLS.catalog) return { ok: true, scenarios: SAMPLE_CATALOG };
            if (tool === PROBE_TOOLS.stopAll) {
                return {
                    ok: true,
                    cancellationAccepted: true,
                    cleanupVerified: verified,
                    message: verified ? 'Drained and directories verified removed.' : 'Stop queued; reaper verifying cleanup.',
                };
            }
            return { ok: true, runs: [], suites: [] };
        },
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true }, scanner: { state: 'ok' } }, agents: [] }),
    });

    page.afterRender();
    await flush();
    await root.querySelector('[data-role="stop-all-btn"]').click();
    await flush();
    const banner = root.querySelector('[data-role="stop-banner"]');
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /Cancellation accepted/);
    assert.match(banner.textContent, /Cleanup pending/);

    verified = true;
    await root.querySelector('[data-role="stop-all-btn"]').click();
    await flush();
    assert.match(banner.textContent, /Cleanup verified/);

    const acceptedOnly = stopAllSummary(normalizeStopAllResult({ ok: true, cancellationAccepted: true, cleanupVerified: false }));
    assert.equal(acceptedOnly.tone, 'warning');
    page.afterUnload();
});

test('T5.7: Keyboard tab navigation, single inline expanded row, guarded Run button, and setup tab invariants', async (t) => {
    const doc = installFakeDocument(t);
    const { root, tabButtons } = makePageRoot();
    const scheduler = makeManualScheduler();
    let modeOverride = 'read-only-shared';

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (tool) => {
            if (tool === PROBE_TOOLS.status) return sampleStatus({ workspaceMode: modeOverride });
            if (tool === PROBE_TOOLS.catalog) return { ok: true, scenarios: SAMPLE_CATALOG };
            return { ok: true, runs: [], suites: [] };
        },
        callMonitor: async () => ({
            ok: true,
            status: { stream: { connected: true }, scanner: { state: 'ok' } },
            agents: [{ agent: 'AchillesIDE/gitAgent', monitoring: { enabled: false }, mode: 'strict', learning: { state: 'normal' } },
                { agent: 'fixture/securityProbeAgent', monitoring: { enabled: true }, mode: 'strict', learning: { state: 'normal' } }],
            settings: { learningWindowHours: 24, knownBad: [], resourceAlerts: {} },
        }),
    });

    page.afterRender();
    await flush();

    // Keyboard tab navigation: ArrowRight, End, Home
    await tabButtons[0].fire('keydown', { key: 'ArrowRight' });
    assert.equal(tabButtons[1].focused, true);
    await tabButtons[1].fire('keydown', { key: 'End' });
    assert.equal(tabButtons[3].focused, true);
    await tabButtons[3].fire('keydown', { key: 'Home' });
    assert.equal(tabButtons[0].focused, true);

    // Single inline expanded row in Anomaly launcher & guarded Run button in read-only-shared
    const rows = root.querySelector('[data-role="scenario-rows"]');
    const firstToggle = rows.elements.find((e) => e.className === 'sp-row-toggle');
    await firstToggle.click();
    assert.equal(rows.elements.filter((e) => e.className === 'sp-detail-row').length, 1);
    const runBtnReadOnly = rows.elements.find((e) => e.dataset.role === 'run-scenario-btn');
    assert.equal(runBtnReadOnly.disabled, true, 'Run is disabled in read-only-shared');

    // Expanding second row collapses the first
    const toggles = rows.elements.filter((e) => e.className === 'sp-row-toggle');
    await toggles[1].click();
    assert.equal(rows.elements.filter((e) => e.className === 'sp-detail-row').length, 1);

    // Disposable mode enables live non-synthetic scenario Run button, keeps offline synthetic locked
    modeOverride = 'disposable-test';
    await page.refreshActive();
    await flush();
    await rows.elements.filter((e) => e.className === 'sp-row-toggle')[0].click();
    assert.equal(rows.elements.find((e) => e.dataset.role === 'run-scenario-btn').disabled, false);
    await rows.elements.filter((e) => e.className === 'sp-row-toggle')[2].click();
    assert.equal(rows.elements.find((e) => e.dataset.role === 'run-scenario-btn').disabled, true, 'offline synthetic stays locked for live run');

    // Setup tab displays fixture, policy comparison, seed keys, journal owner, and A5 pending notice
    await page.showTab('setup');
    await flush();
    assert.match(root.querySelector('[data-role="setup-fixture"]').textContent, /fix-box-1/);
    assert.match(root.querySelector('[data-role="setup-journal"]').textContent, /driver-1/);
    assert.match(root.querySelector('[data-role="setup-policy"]').textContent, /scanPrivateHome/);
    assert.match(root.querySelector('[data-role="setup-locks"]').textContent, /A5 remains pending/);

    // Verify no Monitor settings write tool exists in PROBE_TOOLS
    assert.equal(Object.values(PROBE_TOOLS).some((name) => name.includes('monitor_settings')), false);
    assert.equal(launchReadiness(sampleStatus({ workspaceMode: 'read-only-shared' }).status, null, [], null, SAMPLE_CATALOG[0]).allowed, false);
    page.afterUnload();
});

test('T5.8: Untrusted text XSS safety and strict DOM prohibition of innerHTML/outerHTML/insertAdjacentHTML', (t) => {
    installFakeDocument(t);
    const xssPayload = '<script>alert(1)</script><img src=x onerror=alert(2)>\u202Eevil';
    const node = el('span', { text: xssPayload });
    assert.equal(node.textContent, '<script>alert(1)</script><img src=x onerror=alert(2)><U+202E>evil');
    assert.throws(() => el('a', { attrs: { href: 'javascript:alert(1)' } }), /not allowed/);
    assert.throws(() => { node.innerHTML = '<b>x</b>'; }, /forbidden/);
    assert.throws(() => { node.outerHTML = '<b>x</b>'; }, /forbidden/);
    assert.throws(() => node.insertAdjacentHTML('beforeend', '<b>x</b>'), /forbidden/);

    const breakdown = runStageBreakdown({
        verdict: 'INCONCLUSIVE',
        launch: { status: 'released', summary: xssPayload },
        observation: { status: 'gap', summary: 'gap' },
        evaluation: { status: 'incomplete', summary: 'missing' },
        cleanup: { status: 'verified', summary: 'ok' },
        cleanupVerified: true,
    });
    assert.equal(breakdown.length, 5);
});

test('T5.9: Separate offline/live/optional suite totals and redacted/escaped JSON + Markdown exports', async (t) => {
    const doc = installFakeDocument(t);
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();

    const suite = {
        suiteId: 'suite-1',
        requestId: 'req-suite-1',
        suiteMode: 'full',
        sourceMode: 'disposable-test',
        cleanupStatus: 'verified',
        controls: ['positive', 'negative'],
        exclusions: ['A5 pending'],
        evidenceGaps: ['gap-1'],
        cases: [
            { runId: 'r111111111111', scenarioId: '=CMD()|<script>', mode: 'offline', controlType: 'positive', optional: false, verdict: 'DETECTED', assertionsPassed: true, findingId: 'f-1', cleanupVerified: true, gaps: [] },
            { runId: 'r222222222222', scenarioId: 'r2-temp-script', mode: 'live', controlType: 'positive', optional: false, verdict: 'DETECTED', assertionsPassed: true, findingId: 'f-2', cleanupVerified: true, gaps: [] },
            { runId: 'r333333333333', scenarioId: 'behavior-opt', mode: 'live', controlType: 'positive', optional: true, verdict: 'NOT_RUN', findingId: '', cleanupVerified: true, gaps: [] },
        ],
        secretToken: 'Bearer super-secret-jwt-value-123456',
        rawContent: 'raw-unmasked-secret-bytes',
    };

    const jsonExport = buildSuiteExportJson(suite, { exportedAt: '2026-12-17T00:00:00.000Z', workspaceMode: 'disposable-test' });
    const parsed = JSON.parse(jsonExport);
    assert.equal(parsed.totals.offline.passed, 1);
    assert.equal(parsed.totals.live.passed, 1);
    assert.equal(parsed.totals.optional.notRun, 1);
    assert.doesNotMatch(jsonExport, /super-secret-jwt-value/);
    assert.doesNotMatch(jsonExport, /raw-unmasked-secret-bytes/);

    const mdExport = buildSuiteExportMarkdown(suite, { exportedAt: '2026-12-17T00:00:00.000Z', workspaceMode: 'disposable-test' });
    assert.match(mdExport, /'=CMD\(\)\\\|&lt;script&gt;/);
    assert.equal(escapeMarkdownExportCell('+1|<b>'), "'+1\\|&lt;b&gt;");

    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (tool) => (tool === PROBE_TOOLS.status ? sampleStatus() : { ok: true, runs: [], suites: [suite], scenarios: SAMPLE_CATALOG }),
        callMonitor: async () => ({ ok: true, status: { stream: { connected: true }, scanner: { state: 'ok' } }, agents: [] }),
    });

    page.afterRender();
    await flush();
    await page.showTab('suites');
    await flush();
    await root.querySelector('[data-role="export-md-btn"]').click();
    assert.match(root.querySelector('[data-role="export-preview"]').value, /# Security Probe Suite Report/);
    page.afterUnload();
});

test('T5.10: Light and dark CSS parity, design hygiene, no nested dialogs, and mcp-config.json schema parity', async () => {
    const html = await fs.readFile(path.join(pageRoot, 'security-probe-page.html'), 'utf8');
    const css = await fs.readFile(path.join(pageRoot, 'security-probe-page.css'), 'utf8');
    const mcp = JSON.parse(await fs.readFile(path.join(agentRoot, 'mcp-config.json'), 'utf8'));

    // No nested dialogs
    assert.equal(/<dialog\b/i.test(html), false);

    // Light & dark theme parity + responsive + textarea resize:none + compact inputs
    assert.match(css, /\[data-theme="dark"\]/);
    assert.match(css, /\[data-theme="light"\]/);
    assert.match(css, /@media \(prefers-color-scheme: dark\)/);
    assert.match(css, /@media \(max-width: 1040px\)/);
    assert.match(css, /@media \(max-width: 680px\)/);
    assert.match(css, /resize:\s*none/);
    assert.match(css, /\.sp-input-compact/);

    // Contract parity against mcp-config.json
    const toolMap = new Map(mcp.tools.map((tool) => [tool.name, tool]));
    for (const toolName of Object.values(PROBE_TOOLS)) {
        const spec = toolMap.get(toolName);
        assert.ok(spec, `${toolName} exists in mcp-config.json`);
        assert.equal(spec.tags.includes('admin'), true, `${toolName} is tagged admin`);
    }

    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.status).inputSchema, probeArgs.status()), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.catalog).inputSchema, probeArgs.catalog({ family: 'R2', mode: 'live', controlType: 'positive' })), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.history).inputSchema, probeArgs.history({ runId: 'r0123456789ab', limit: 25, includeAudit: true })), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.runStart).inputSchema, probeArgs.runStart({ requestId: 'req-1234', scenarioId: 'r2-temp-script', presetId: 'small', preSnapshot: {} })), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.suiteStart).inputSchema, probeArgs.suiteStart({ requestId: 'suite-1234', suiteMode: 'full', scenarioIds: ['r2-temp-script'] })), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.runEvaluate).inputSchema, probeArgs.runEvaluate({ runId: 'r0123456789ab', postSnapshot: {} })), []);
    assert.deepEqual(schemaViolations(toolMap.get(PROBE_TOOLS.stopAll).inputSchema, probeArgs.stopAll({ reason: 'administrator_stop_all', requestId: 'stop-1234' })), []);
});

test('T5.11: Real runner status/catalog/suite/history/stop_all integrate cleanly with UI normalizers and policy comparison (B4)', async (t) => {
    const doc = installFakeDocument(t);
    const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sp-t5-runner-'));
    t.after(() => fsSync.rmSync(tmp, { recursive: true, force: true }));
    const sockDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sp-t5s-'));
    t.after(() => fsSync.rmSync(sockDir, { recursive: true, force: true }));

    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const keyPath = path.join(tmp, 'driver-public.pem');
    fsSync.writeFileSync(keyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });

    const dataRoot = path.join(tmp, 'data');
    const adminSecret = crypto.randomBytes(16).toString('hex');
    const lifecycleSecret = crypto.randomBytes(16).toString('hex');
    const socketPath = path.join(sockDir, 'runner.sock');
    const env = {
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        SECURITY_PROBE_DATA_ROOT: dataRoot,
        SECURITY_PROBE_VERIFY_KEY_PATH: keyPath,
        SECURITY_PROBE_IPC_SOCKET: socketPath,
        SECURITY_PROBE_IPC_SECRET: adminSecret,
        SECURITY_PROBE_WORKSPACE_ID: 'ws-ui-int',
        SECURITY_PROBE_BOX_ID: 'box-ui-int',
        SECURITY_PROBE_CONTAINER_ID: 'test-container', SECURITY_PROBE_ENABLE_GENERATION: '1',
        SECURITY_PROBE_BOOT_ID: 'test-boot',
    };

    const runner = await startRunner({
        env,
        socketPath,
        adminSecret,
        lifecycleSecret,
        dataRoot,
        cgroupCheckImpl: () => ({ ok: true }),
        storageCheckImpl: () => ({ ok: true }),
        skipRuntimeCheck: true,
    });
    t.after(() => runner.close());

    const callRealProbe = (tool, args = {}) => dispatchSecurityProbeTool(tool, {
        tool,
        input: args,
        metadata: {
            invocation: {
                iss: 'router',
                sub: 'user:admin-1',
                tool,
                actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] },
                user: { id: 'admin-1', roles: ['admin'] },
            },
        },
    }, env, { authInfoFromInvocationImpl: authInfoFromInvocation });

    const rawStatus = await callRealProbe(PROBE_TOOLS.status);
    const normStatus = normalizeProbeStatus(rawStatus);
    assert.equal(normStatus.workspaceMode, 'disposable-test');
    assert.equal(normStatus.fixtureAdmitted, true);
    assert.equal(normStatus.limitsEnforced, true);
    assert.equal(normStatus.quotas.enforced, true);

    const rawCatalog = await callRealProbe(PROBE_TOOLS.catalog);
    const normCatalog = normalizeCatalog(rawCatalog);
    assert.ok(normCatalog.length >= 25);
    assert.equal(normCatalog.some((s) => s.id === 'r2-temp-script' && s.eligibleLive === true), true);

    const suiteStart = await callRealProbe(PROBE_TOOLS.suiteStart, {
        requestId: 'req-ui-suite-1',
        suiteMode: 'forward',
        scenarioIds: ['r2-temp-script', 'r8-marker-fresh'],
    });
    assert.equal(suiteStart.ok, true);

    assert.equal(suiteStart.suite.runIds.length, 1);
    assert.equal(suiteStart.suite.cases[0].scenarioId, 'r2-temp-script');
    assert.equal(suiteStart.suite.cases[0].presetId, 'live-fast');
    assert.equal(suiteStart.suite.cases[0].stage, 'Requested');
    assert.deepEqual(normCatalog.find(row => row.id === 'r2-temp-script').presets.map(preset => preset.id), ['live-fast']);

    const rawHistory = await callRealProbe(PROBE_TOOLS.history, { suiteId: suiteStart.suite.suiteId, limit: 25 });
    const normHistory = normalizeHistory(rawHistory);
    assert.equal(normHistory.suites.length, 1);
    assert.equal(normHistory.suites[0].requestId, 'req-ui-suite-1');
    assert.equal(normHistory.suites[0].cases.length, 1);
    assert.equal(normHistory.suites[0].cases[0].runId, suiteStart.suite.runIds[0]);

    const rawStop = await callRealProbe(PROBE_TOOLS.stopAll, { reason: 'ui_integration_check' });
    const normStop = normalizeStopAllResult(rawStop);
    assert.equal(normStop.cancellationAccepted, true);
    assert.equal(normStop.auditId, rawStop.stopId);

    // Mount SecurityProbePage against live runner IPC responses and verify rendered UI state
    const { root } = makePageRoot();
    const scheduler = makeManualScheduler();
    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        location: { search: '', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: (tool, args) => callRealProbe(tool, args),
        callMonitor: async () => ({
            ok: true,
            status: { stream: { connected: true }, scanner: { state: 'ok' } },
            agents: [],
            settings: {
                resourceAlerts: {
                    diskIo: { enabled: true },
                    diskWritten: { enabled: false },
                    diskFootprint: { enabled: true },
                },
            },
        }),
    });
    page.afterRender();
    const deadline = Date.now() + 2000;
    while (page.catalog.length < 25 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await flush();
    assert.ok(page.catalog.length >= 25);
    assert.equal(root.querySelector('[data-role="scenario-rows"]').children.length >= 25, true);
    page.afterUnload();

    // Verify diskIo / diskWritten -> 'io' and diskFootprint -> 'openFiles' matching Router hello echo
    const comparison = effectivePolicyComparison(
        {
            journal: {
                policyEcho: {
                    off: [],
                    scanPrivateHome: [],
                    diskMetrics: ['io', 'openFiles'],
                },
            },
        },
        null,
        [],
        {
            resourceAlerts: {
                diskIo: { enabled: true },
                diskWritten: { enabled: false },
                diskFootprint: { enabled: true },
            },
        },
    );
    const diskRow = comparison.find((r) => r.list === 'diskMetrics');
    assert.equal(diskRow.matched, true);
    assert.deepEqual(diskRow.requested, ['io', 'openFiles']);
});

test('T5: select only the probe agent, exclude missing proof and unverified cleanup', () => {
    const target = { agent: 'fixture/securityProbeAgent', monitoringEnabled: true, mode: 'strict' };
    const rows = [{ agent: 'first/anotherAgent' }, target];
    const status = normalizeProbeStatus(sampleStatus());
    assert.equal(probeRow(status, rows), target);
    assert.equal(probeRow(status, [...rows, { agent: 'other/securityProbeAgent' }]), null);
    assert.equal(probeRow({ targetAgent: 'other/securityProbeAgent' }, rows), undefined);
    const unavailable = effectivePolicyComparison(status, {}, rows, null);
    assert.equal(unavailable[2].matched, null);
    assert.ok(effectivePolicyComparison({}, {}, [], {}).every(row => row.matched === null));
    const statusWithoutQuotas = normalizeProbeStatus(sampleStatus({ quotas: { enforced: false } }));
    assert.equal(launchReadiness(statusWithoutQuotas, { connected: true }, rows, null).allowed, false);
    assert.equal(launchReadiness(status, null, rows, null).allowed, false);
    const ready = normalizeBehaviorProfile({ profile: {
        mode: 'shadow', compatible: true, features: ['rss'], coverage: { state: 'observing' },
        candidate: { state: 'sealed', metrics: { rss: { ready: true, count: 3001, days: 3 } } },
    } });
    assert.equal(ready.eligibleMinutes, 3001);
    const cases = [
        { mode: 'live', verdict: 'DETECTED', cleanupVerified: true, assertionsPassed: false },
        { mode: 'live', verdict: 'DETECTED', cleanupVerified: false, assertionsPassed: true },
    ];
    const totals = computeSuiteTotals({ cases }).live;
    assert.equal(totals.passed, 0);
    assert.equal(totals.failed, 1);
    assert.equal(totals.inconclusive, 1);
});

test('T5: a resumed suite stays selected on polling outside the latest page', async (t) => {
    const doc = installFakeDocument(t);
    const scheduler = makeManualScheduler();
    const seen = [];
    const { root } = makePageRoot();
    const page = new SecurityProbePage(root, () => {}, {
        document: doc,
        window: { addEventListener() {}, removeEventListener() {} },
        location: { search: '?suiteId=s_old', hash: '#security-probe-page' },
        sessionStorage: makeMemoryStorage(),
        schedule: scheduler.schedule.bind(scheduler),
        unschedule: scheduler.unschedule.bind(scheduler),
        callProbe: async (name, args) => {
            if (name === PROBE_TOOLS.status) return sampleStatus();
            if (name === PROBE_TOOLS.catalog) return { scenarios: SAMPLE_CATALOG };
            seen.push(args.suiteId);
            return { suites: [{ suiteId: args.suiteId || 's_new', cases: [] }] };
        },
        callMonitor: async () => ({ status: { stream: { connected: true } }, agents: [] }),
    });
    t.after(() => page.afterUnload());
    page.afterRender();
    await flush();
    assert.equal(page.activeSuite.suiteId, 's_old');
    await scheduler.runPending();
    await flush();
    assert.deepEqual(seen, ['s_old', 's_old']);
    assert.equal(page.activeSuite.suiteId, 's_old');
});
