import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    EMPTY_MESSAGE,
    FAILED_MESSAGE,
    GENERIC_UNAVAILABLE_MESSAGE,
    LIST_FAILED_MESSAGE,
    LOADING_MESSAGE,
    LOG_FAILED_MESSAGE,
    MASKING_NOTICE,
    NO_AGENTS_MESSAGE,
    REASON_COPY,
    STARTING_MESSAGE,
    UNSUPPORTED_MESSAGE,
    instanceMessage,
    staleMessage,
} from '../IDE-plugins/workspace-monitor/components/workspace-monitor-dashboard/workspace-monitor-agent-log-model.js';
import { WorkspaceMonitorAgentLogs } from '../IDE-plugins/workspace-monitor/components/workspace-monitor-dashboard/workspace-monitor-agent-logs.js';

const LIST = 'workspace_monitor_agent_logs_list';
const GET = 'workspace_monitor_agent_logs_get';
const componentDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'IDE-plugins', 'workspace-monitor', 'components', 'workspace-monitor-dashboard');

// A small DOM: only what the controller touches. It records element creation, listeners and writes.
class TextNode {
    constructor(text) {
        this.nodeType = 3;
        this.textContent = text;
        this.parent = null;
    }
}

class Element {
    constructor(tagName) {
        this.tagName = tagName;
        this.nodeType = 1;
        this.attributes = new Map();
        this.children = [];
        this.dataset = {};
        this.listeners = new Map();
        this.className = '';
        this.hidden = false;
        this.title = '';
        this.disabled = false;
        this.label = '';
        this.selected = '';
        this.offset = 0;
        this.scrollHeight = 0;
        this.clientHeight = 100;
        this.scrolledIntoView = 0;
        this.parent = null;
        this.ownText = '';
        this.writes = 0;
        this.mutations = 0;
    }

    get textContent() { return this.children.length ? this.children.map((child) => child.textContent).join('') : this.ownText; }
    set textContent(value) {
        for (const child of this.children) child.parent = null;
        this.children = [];
        this.ownText = String(value);
        this.writes += 1;
    }
    // A real scroller clamps scrollTop to the scrollable range.
    get scrollTop() { return Math.min(this.offset, Math.max(0, this.scrollHeight - this.clientHeight)); }
    set scrollTop(value) { this.offset = Math.max(0, Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight))); }
    get value() { return this.selected; }
    set value(value) { this.selected = String(value); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    append(...nodes) {
        for (const node of nodes) {
            node.parent = this;
            this.children.push(node);
        }
        this.mutations += 1;
    }
    replaceChildren(...nodes) {
        for (const child of this.children) child.parent = null;
        this.children = [];
        this.ownText = '';
        this.append(...nodes);
    }
    remove() {
        if (!this.parent) return;
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
        this.parent.mutations += 1;
        this.parent = null;
    }
    addEventListener(name, listener) {
        this.listeners.set(name, [...(this.listeners.get(name) || []), listener]);
    }
    fire(name, event = {}) {
        for (const listener of this.listeners.get(name) || []) listener({ preventDefault() {}, ...event });
    }
    scrollIntoView() { this.scrolledIntoView += 1; }
}

function descendants(element) {
    return element.children.flatMap((child) => child.nodeType === 1 ? [child, ...descendants(child)] : []);
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

async function flush() {
    for (let count = 0; count < 60; count += 1) await Promise.resolve();
}

const AGENTS = [
    { id: 'ploinky_basic_explorer_ws_ab12cd34', agentName: 'explorer', repoName: 'AssistOSExplorer', alias: null, runtime: 'podman', canaryOf: null, status: { status: 'running', running: true, ready: true } },
    { id: 'ploinky_bizanso_bizanso_ws_ab12cd34__canary', agentName: 'bizanso', repoName: 'bizanso', alias: null, runtime: 'podman', canaryOf: 'bizanso', status: null },
    { id: 'sandboxed_agent', agentName: 'demo', repoName: 'demo', alias: 'Demo agent', runtime: 'bwrap', canaryOf: null, status: { status: 'exited', running: false, ready: false } },
];

const RUNTIME_CAPABILITIES = { streams: true, timestamps: true };
const PLAIN_CAPABILITIES = { streams: false, timestamps: false };

function item(lines, extra = {}) {
    return {
        state: 'available', reason: null, retryable: false, kind: 'runtime', sourceId: 'oci:c628f0e1ee8c',
        lines: lines.map((line) => (typeof line === 'string' ? { text: line } : line)),
        truncated: false, running: true, capabilities: PLAIN_CAPABILITIES, masking: 'basic', ...extra,
    };
}

function unavailable(reason, extra = {}) {
    return {
        state: 'unavailable', reason, retryable: true, kind: null, sourceId: null, lines: [],
        truncated: false, running: null, capabilities: PLAIN_CAPABILITIES, masking: 'basic', ...extra,
    };
}

const CORE_ROLES = ['agents', 'search', 'counter', 'prev', 'next', 'reload', 'lines', 'pause', 'jump', 'meta', 'notice', 'instance', 'viewport', 'rows'];
const EXTRA_ROLES = ['streams', 'stream-all', 'stream-stdout', 'stream-stderr', 'only-matches', 'wrap', 'timestamps', 'copy', 'download'];

// The default handler serves AGENTS and the item held in `state.get`.
function harness(t, { extras = false, agents = AGENTS, clock = new Date(2026, 11, 3, 12, 1, 7), ...options } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const created = [];
    const documentListeners = new Map();
    const previousDocument = globalThis.document;
    const fakeDocument = {
        visibilityState: 'visible',
        body: new Element('body'),
        createElement: (tag) => { created.push(tag); return new Element(tag); },
        createTextNode: (text) => new TextNode(text),
        addEventListener: (name, listener) => documentListeners.set(name, [...(documentListeners.get(name) || []), listener]),
        removeEventListener: (name, listener) => documentListeners.set(name, (documentListeners.get(name) || []).filter((entry) => entry !== listener)),
        dispatch: (name) => { for (const listener of documentListeners.get(name) || []) listener({}); },
        listenerCount: (name) => (documentListeners.get(name) || []).length,
    };
    globalThis.document = fakeDocument;

    const elements = new Map();
    for (const role of [...CORE_ROLES, ...(extras ? EXTRA_ROLES : [])]) {
        elements.set(role, new Element(role === 'agents' || role === 'lines' ? 'select' : 'div'));
    }
    elements.get('prev').disabled = true;
    elements.get('next').disabled = true;
    elements.get('viewport').scrollHeight = 1_000;
    if (extras) {
        elements.get('wrap').setAttribute('aria-pressed', 'true');
        elements.get('stream-all').setAttribute('aria-pressed', 'true');
    }

    const state = { agents, get: item([]), list: undefined, getResponder: null };
    const calls = [];
    const violations = [];
    const statuses = [];
    const statusEl = new Element('div');
    const callMonitor = (name, args, callOptions) => {
        calls.push({ name, args, signal: callOptions?.signal });
        if (!(callOptions?.signal instanceof AbortSignal)) violations.push(`${name} without an abort signal`);
        if (name === GET) {
            if (typeof args.agent !== 'string' || !args.agent) violations.push('get without an agent id');
            if (typeof args.lines !== 'number') violations.push(`lines is ${typeof args.lines}`);
            if (typeof args.maxBytes !== 'number') violations.push(`maxBytes is ${typeof args.maxBytes}`);
        }
        if (name === LIST) {
            const response = state.list ? state.list() : { ok: true, supported: true, agents: state.agents };
            return response instanceof Promise ? response : Promise.resolve(response);
        }
        const response = state.getResponder ? state.getResponder(args) : { ok: true, supported: true, agent: state.agents.find((agent) => agent.id === args.agent) ?? null, item: state.get };
        return response instanceof Promise ? response : Promise.resolve(response);
    };
    const copied = [];
    const saved = [];
    const logs = new WorkspaceMonitorAgentLogs({
        querySelector: (selector) => elements.get(selector.match(/data-role="agent-log-([^"]+)"/)?.[1]) ?? null,
    }, {
        callMonitor,
        setStatus: (message) => { statuses.push(message); statusEl.textContent = message; },
        getStatus: () => statusEl.textContent,
        now: () => new Date(clock),
        writeClipboard: async (text) => {
            if (options.clipboardFails) throw new Error('denied');
            copied.push(text);
        },
        saveFile: (name, text) => saved.push({ name, text }),
    });
    logs.initialize();
    t.after(() => {
        logs.stop();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        assert.deepEqual(violations, [], 'every callMonitor call must carry an abort signal and number arguments');
    });
    const rowElements = () => elements.get('rows').children;
    return {
        logs, calls, statuses, statusEl, copied, saved, state, created, elements, fakeDocument, documentListeners,
        el: (role) => elements.get(role),
        rows: rowElements,
        rowText: (row) => row.children.at(-1).textContent,
        marks: (row) => row.children.at(-1).children.filter((node) => node.tagName === 'mark'),
        texts: () => rowElements().map((row) => row.children.at(-1).textContent),
        calls_: (name) => calls.filter((call) => call.name === name),
        options: () => descendants(elements.get('agents')).filter((node) => node.tagName === 'option'),
        setClock: (date) => { clock = date; },
        async open() { void logs.start(); await flush(); },
        async poll(times = 1) { for (let count = 0; count < times; count += 1) { t.mock.timers.tick(2_000); await flush(); } },
        async type(text) {
            elements.get('search').value = text;
            elements.get('search').fire('input');
            t.mock.timers.tick(150);
            await flush();
        },
        key(key, shiftKey = false) { elements.get('search').fire('keydown', { key, shiftKey }); },
    };
}

test('opening the tab lists agents, then reads the first one with numeric arguments and an abort signal', async (t) => {
    const view = harness(t);
    view.state.get = item(['line one', 'line two']);
    await view.open();
    assert.deepEqual(view.calls.map((call) => call.name), [LIST, GET]);
    assert.deepEqual(view.calls[0].args, {});
    assert.deepEqual(view.calls[1].args, { agent: AGENTS[0].id, lines: 500, maxBytes: 1_048_576 });
    assert.equal(typeof view.calls[1].args.lines, 'number');
    assert.ok(view.calls[0].signal instanceof AbortSignal);
    assert.ok(view.calls[1].signal instanceof AbortSignal);
    assert.deepEqual(view.texts(), ['line one', 'line two']);
    assert.equal(view.el('viewport').dataset.state, 'populated');
    assert.equal(view.el('viewport').getAttribute('aria-busy'), 'false');
    assert.deepEqual(view.statuses, [LOADING_MESSAGE, 'Following explorer; refreshing every 2 seconds.']);
});

test('the picker holds one option per agent, grouped by repository, with canary and status labels', async (t) => {
    const view = harness(t);
    await view.open();
    const groups = view.el('agents').children;
    assert.deepEqual(groups.map((group) => [group.tagName, group.label]), [
        ['optgroup', 'AssistOSExplorer'], ['optgroup', 'bizanso'], ['optgroup', 'demo'],
    ]);
    assert.deepEqual(view.options().map((option) => [option.value, option.textContent]), [
        [AGENTS[0].id, 'explorer (running)'],
        [AGENTS[1].id, 'bizanso (canary)'],
        ['sandboxed_agent', 'Demo agent (stopped)'],
    ]);
    assert.equal(view.options().length, AGENTS.length);
    assert.equal(view.options()[1].title, AGENTS[1].id);
    assert.doesNotMatch(view.options()[1].textContent, /\((running|stopped|null|unknown)\)/);
    assert.equal(view.el('agents').value, AGENTS[0].id);
});

test('changing the selection reads the new agent and a late response for the old one renders nothing', async (t) => {
    const view = harness(t);
    const first = deferred();
    view.state.getResponder = (args) => (args.agent === AGENTS[0].id
        ? first.promise
        : { ok: true, supported: true, agent: AGENTS[2], item: item(['second agent line'], { sourceId: 'sandbox:0f1e2d3c4b5a' }) });
    await view.open();
    assert.equal(view.el('viewport').getAttribute('aria-busy'), 'true');
    view.el('agents').value = 'sandboxed_agent';
    view.el('agents').fire('change');
    await flush();
    assert.deepEqual(view.calls_(GET).map((call) => call.args.agent), [AGENTS[0].id, 'sandboxed_agent']);
    assert.equal(view.calls_(GET)[0].signal.aborted, true, 'the superseded read is aborted');
    assert.deepEqual(view.texts(), ['second agent line']);
    const mutations = view.el('rows').mutations;
    first.resolve({ ok: true, supported: true, agent: AGENTS[0], item: item(['old agent line']) });
    await flush();
    assert.deepEqual(view.texts(), ['second agent line']);
    assert.equal(view.el('rows').mutations, mutations);
    assert.match(view.statuses.at(-1), /^Following Demo agent;/);
});

test('a query highlights matching text with mark elements and reports "1 of N lines" after the debounce', async (t) => {
    const view = harness(t);
    view.state.get = item(['Error: boom', 'all fine', 'second ERROR and another error']);
    await view.open();
    view.el('search').value = 'error';
    view.el('search').fire('input');
    t.mock.timers.tick(149);
    await flush();
    assert.equal(view.el('counter').textContent, '', 'not applied before 150 ms');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(view.el('counter').textContent, '1 of 2 lines');
    assert.deepEqual(view.marks(view.rows()[0]).map((mark) => mark.textContent), ['Error']);
    assert.deepEqual(view.marks(view.rows()[2]).map((mark) => mark.textContent), ['ERROR', 'error'], 'all occurrences are highlighted');
    assert.equal(view.marks(view.rows()[1]).length, 0);
    assert.equal(view.rowText(view.rows()[0]), 'Error: boom', 'highlighting never changes the text');
    assert.equal(view.rows()[0].dataset.current, 'true');
    assert.equal(view.el('next').disabled, false);
    assert.equal(view.rows()[0].scrolledIntoView, 1);
    assert.equal(view.el('jump').hidden, false, 'a match scrolls the view and suspends auto-scroll');
});

test('Enter moves to the next match, Shift+Enter to the previous one, Escape clears the query', async (t) => {
    const view = harness(t);
    view.state.get = item(['hit a', 'miss', 'hit b', 'hit c']);
    await view.open();
    await view.type('hit');
    assert.equal(view.el('counter').textContent, '1 of 3 lines');
    view.key('Enter');
    assert.equal(view.el('counter').textContent, '2 of 3 lines');
    assert.equal(view.rows()[2].dataset.current, 'true');
    assert.equal(view.rows()[0].dataset.current, undefined);
    view.key('Enter');
    view.key('Enter');
    assert.equal(view.el('counter').textContent, '1 of 3 lines', 'next wraps around');
    view.key('Enter', true);
    assert.equal(view.el('counter').textContent, '3 of 3 lines', 'previous wraps around');
    assert.equal(view.rows()[3].dataset.current, 'true');
    view.el('prev').fire('click');
    assert.equal(view.el('counter').textContent, '2 of 3 lines');
    view.el('next').fire('click');
    assert.equal(view.el('counter').textContent, '3 of 3 lines');
    view.key('Escape');
    assert.equal(view.el('search').value, '');
    assert.equal(view.el('counter').textContent, '');
    assert.equal(view.rows().flatMap((row) => view.marks(row)).length, 0);
    assert.equal(view.el('prev').disabled, true);
});

test('Enter right after typing applies the pending query instead of skipping the first match', async (t) => {
    const view = harness(t);
    view.state.get = item(['hit a', 'hit b']);
    await view.open();
    view.el('search').value = 'hit';
    view.el('search').fire('input');
    view.key('Enter');
    assert.equal(view.el('counter').textContent, '1 of 2 lines');
    view.key('Enter');
    assert.equal(view.el('counter').textContent, '2 of 2 lines');
});

test('a query with no match says so and disables the match buttons', async (t) => {
    const view = harness(t);
    view.state.get = item(['alpha']);
    await view.open();
    await view.type('zzz');
    assert.equal(view.el('counter').textContent, 'No matching lines');
    assert.equal(view.el('next').disabled, true);
});

test('a line containing <script> renders as text and only text nodes and mark elements are created for rows', async (t) => {
    const view = harness(t);
    const hostile = '<script>alert(1)</script> <img src=x onerror=alert(2)>';
    view.state.get = item([hostile]);
    await view.open();
    await view.type('script');
    const row = view.rows()[0];
    assert.equal(view.rowText(row), hostile);
    assert.deepEqual(view.marks(row).map((mark) => mark.textContent), ['script', 'script']);
    const allowed = new Set(['option', 'optgroup', 'div', 'span', 'mark']);
    assert.deepEqual([...new Set(view.created)].filter((tag) => !allowed.has(tag)), []);
    assert.equal(descendants(row).filter((node) => node.tagName === 'script' || node.tagName === 'img').length, 0);
});

test('after 2,000 ms a second read happens and an unchanged response writes nothing', async (t) => {
    const view = harness(t);
    view.state.get = item(['a', 'b', 'c']);
    await view.open();
    const rows = view.rows().slice();
    const rowsMutations = view.el('rows').mutations;
    const statusCount = view.statuses.length;
    const writes = ['meta', 'counter', 'notice', 'instance'].map((role) => view.el(role).writes);
    t.mock.timers.tick(1_999);
    await flush();
    assert.equal(view.calls_(GET).length, 1, 'no read before 2,000 ms');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(view.calls_(GET).length, 2);
    assert.equal(view.calls_(LIST).length, 1, 'follow polls re-read the log, not the list');
    assert.equal(view.el('rows').mutations, rowsMutations, 'no rows container mutation');
    assert.deepEqual(view.rows(), rows, 'the same row elements remain');
    assert.equal(view.statuses.length, statusCount, 'the status text is not rewritten');
    assert.deepEqual(['meta', 'counter', 'notice', 'instance'].map((role) => view.el(role).writes), writes);
    await view.poll(3);
    assert.equal(view.calls_(GET).length, 5);
    assert.equal(view.el('rows').mutations, rowsMutations);
    assert.equal(view.statuses.length, statusCount);
});

test('a status written by another part of the dashboard is restored once, and unchanged polls write nothing', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    const following = 'Following explorer; refreshing every 2 seconds.';
    assert.equal(view.statusEl.textContent, following);
    const writes = view.statuses.length;
    await view.poll(3);
    assert.equal(view.statuses.length, writes, 'unchanged polls with no foreign write write nothing');
    view.statusEl.textContent = 'Overview updated';
    await view.poll();
    assert.equal(view.statusEl.textContent, following);
    assert.equal(view.statuses.length, writes + 1, 'exactly one write restores it');
    await view.poll(3);
    assert.equal(view.statuses.length, writes + 1);
});

test('new lines are appended and old lines leave the window without rewriting the rows that stay', async (t) => {
    const view = harness(t);
    view.state.get = item(['a', 'b', 'c']);
    await view.open();
    const [, b, c] = view.rows();
    view.state.get = item(['b', 'c', 'd', 'e']);
    await view.poll();
    assert.deepEqual(view.texts(), ['b', 'c', 'd', 'e']);
    assert.equal(view.rows()[0], b);
    assert.equal(view.rows()[1], c);
    assert.equal(view.rows().length, 4);
});

test('an unchanged window of repeated identical lines appends 0 rows and drops 0', async (t) => {
    const view = harness(t);
    view.state.get = item(['tick', 'tick']);
    await view.open();
    const rows = view.rows().slice();
    const mutations = view.el('rows').mutations;
    await view.poll(2);
    assert.deepEqual(view.rows(), rows);
    assert.equal(view.el('rows').mutations, mutations);
    view.state.get = item(['tick', 'tick', 'tick']);
    await view.poll();
    assert.deepEqual(view.texts(), ['tick', 'tick', 'tick']);
    assert.equal(view.rows()[0], rows[0], 'the longest overlap keeps both existing rows');
    assert.equal(view.rows()[1], rows[1]);
});

test('repeated identical timestamped lines reconcile on time, stream and text', async (t) => {
    const view = harness(t);
    const at = (second) => `2026-12-03T11:49:0${second}.000000000+02:00`;
    const row = (second) => ({ time: at(second), stream: 'stdout', text: 'tick' });
    view.state.get = item([row(0), row(1), row(2)], { capabilities: RUNTIME_CAPABILITIES });
    await view.open();
    const kept = view.rows().slice(1);
    const mutations = view.el('rows').mutations;
    await view.poll();
    assert.equal(view.el('rows').mutations, mutations, 'identical timestamped window writes nothing');
    view.state.get = item([row(1), row(2), row(3)], { capabilities: RUNTIME_CAPABILITIES });
    await view.poll();
    assert.equal(view.rows().length, 3);
    assert.deepEqual(view.rows().slice(0, 2), kept);
});

test('Pause stops the calls and pressing it again resumes them', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    assert.equal(view.el('pause').getAttribute('aria-pressed'), 'false');
    assert.equal(view.el('pause').textContent, 'Pause');
    view.el('pause').fire('click');
    assert.equal(view.el('pause').getAttribute('aria-pressed'), 'true');
    assert.equal(view.el('pause').textContent, 'Pause', 'the label stays fixed; aria-pressed carries the state');
    assert.equal(view.statuses.at(-1), 'Paused on explorer. Select Pause again to resume.');
    assert.doesNotMatch(view.statuses.at(-1), /Follow/);
    const count = view.calls.length;
    await view.poll(3);
    assert.equal(view.calls.length, count, 'no calls while paused');
    assert.equal(view.calls[0].signal.aborted, true);
    view.el('pause').fire('click');
    await flush();
    assert.equal(view.calls.length, count + 1, 'resuming reads at once');
    assert.equal(view.el('pause').getAttribute('aria-pressed'), 'false');
    await view.poll();
    assert.equal(view.calls.length, count + 2);
});

test('Pause before the first response replaces the loading view with a neutral paused notice', async (t) => {
    const view = harness(t);
    const pending = deferred();
    view.state.list = () => pending.promise;
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'loading');
    view.el('pause').fire('click');
    assert.equal(view.el('viewport').dataset.state, 'paused');
    assert.equal(view.el('viewport').getAttribute('aria-busy'), 'false');
    assert.equal(view.el('notice').textContent, 'Paused. Select Pause again to load this agent\'s output.');
    assert.equal(view.el('notice').hidden, false);
    assert.equal(view.statuses.at(-1), 'Paused.', 'no label is known yet');
    assert.doesNotMatch(view.statuses.at(-1), /Paused on/);
    await view.poll(3);
    assert.equal(view.el('viewport').dataset.state, 'paused');
    view.state.list = undefined;
    view.state.get = item(['now loaded']);
    pending.resolve({ ok: true, supported: true, agents: AGENTS });
    await flush();
    assert.deepEqual(view.texts(), [], 'the superseded response renders nothing');
    view.el('pause').fire('click');
    assert.equal(view.el('viewport').dataset.state, 'loading', 'resuming shows loading again');
    await flush();
    assert.deepEqual(view.texts(), ['now loaded']);
    assert.equal(view.el('viewport').dataset.state, 'populated');
});

test('Pause during an in-flight read ignores the late response', async (t) => {
    const view = harness(t);
    const pending = deferred();
    view.state.getResponder = () => pending.promise;
    await view.open();
    view.el('pause').fire('click');
    pending.resolve({ ok: true, supported: true, agent: AGENTS[0], item: item(['late']) });
    await flush();
    assert.deepEqual(view.texts(), []);
});

test('a paused view still loads once when another agent is selected', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    view.el('pause').fire('click');
    view.el('agents').value = 'sandboxed_agent';
    view.el('agents').fire('change');
    await flush();
    assert.equal(view.calls_(GET).length, 2);
    await view.poll(2);
    assert.equal(view.calls_(GET).length, 2, 'and then stays paused');
    assert.equal(view.statuses.at(-1), 'Paused on Demo agent. Select Pause again to resume.');
});

test('each state and reason shows its copy', async (t) => {
    const view = harness(t);
    const check = async (response, state, copy, rows, notice = copy) => {
        view.state.get = response;
        await view.poll();
        assert.equal(view.el('viewport').dataset.state, state, JSON.stringify(response.reason ?? response.state));
        assert.equal(view.statuses.at(-1), copy);
        assert.equal(view.el('notice').textContent, notice);
        assert.equal(view.el('notice').hidden, notice === '');
        assert.deepEqual(view.texts(), rows);
    };
    view.state.get = item([]);
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'empty');
    assert.equal(view.el('notice').textContent, EMPTY_MESSAGE);
    assert.equal(view.el('notice').hidden, false);
    assert.equal(view.statuses.at(-1), EMPTY_MESSAGE);
    await check(item(['x']), 'populated', 'Following explorer; refreshing every 2 seconds.', ['x'], '');
    await check(item(['boot 1'], { state: 'starting', kind: 'startup', sourceId: 'startup:run-1', running: null }), 'starting', STARTING_MESSAGE, ['boot 1'], '');
    await check(item(['npm ERR!'], { state: 'failed', kind: 'startup', sourceId: 'startup:run-1', running: null, summary: 'The agent did not become ready.' }),
        'failed', `${FAILED_MESSAGE} The agent did not become ready.`, ['npm ERR!']);
    await check(item([], { state: 'starting', kind: 'startup', sourceId: 'startup:run-1', running: null }), 'starting', STARTING_MESSAGE, []);
    for (const reason of ['agent_not_found', 'no_runtime_instance', 'container_missing', 'ownership_unproven', 'log_not_recorded', 'unsupported_runtime']) {
        await check(unavailable(reason), 'unavailable', REASON_COPY[reason], []);
    }
    for (const reason of ['busy', 'timeout', 'engine_error', 'changed', 'registry_unreadable', 'output_too_large']) {
        await check(unavailable(reason, { state: 'error' }), 'error', REASON_COPY[reason], []);
        assert.doesNotMatch(REASON_COPY[reason], /restart/i);
    }
    await check(unavailable('brand_new_reason'), 'unavailable', GENERIC_UNAVAILABLE_MESSAGE, []);
    await check(unavailable('x', { state: 'brand_new_state' }), 'unavailable', GENERIC_UNAVAILABLE_MESSAGE, []);
    const before = view.calls_(GET).length;
    await check(item(['back again']), 'populated', 'Following explorer; refreshing every 2 seconds.', ['back again'], '');
    assert.equal(view.calls_(GET).length, before + 1, 'polling continued through every state');
});

test('an error item with rows already shown keeps them and is stale, with the reason in the notice', async (t) => {
    const view = harness(t);
    view.state.get = item(['kept']);
    await view.open();
    const checked = new Date(2026, 11, 3, 12, 1, 7).toLocaleTimeString();
    view.setClock(new Date(2026, 11, 3, 12, 5, 0));
    view.state.get = unavailable('timeout', { state: 'error' });
    await view.poll();
    assert.deepEqual(view.texts(), ['kept']);
    assert.equal(view.el('viewport').dataset.state, 'stale');
    assert.equal(view.statuses.at(-1), staleMessage(checked));
    assert.equal(view.el('notice').textContent, REASON_COPY.timeout);
    assert.equal(view.el('notice').hidden, false);
    view.state.get = item(['kept', 'more']);
    await view.poll();
    assert.equal(view.el('viewport').dataset.state, 'populated');
    assert.equal(view.el('notice').hidden, true);
    assert.deepEqual(view.texts(), ['kept', 'more']);
});

test('supported:false from the list shows the unsupported notice and stops polling', async (t) => {
    const view = harness(t);
    view.state.list = () => ({ ok: true, supported: false, agents: [] });
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'unsupported');
    assert.equal(view.el('notice').textContent, UNSUPPORTED_MESSAGE);
    assert.equal(view.statuses.at(-1), UNSUPPORTED_MESSAGE);
    assert.equal(view.calls.length, 1);
    await view.poll(3);
    assert.equal(view.calls.length, 1, 'no further calls');
});

test('supported:false from a read stops polling too', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    view.state.getResponder = () => ({ ok: true, supported: false });
    await view.poll();
    assert.equal(view.el('viewport').dataset.state, 'unsupported');
    assert.deepEqual(view.texts(), [], 'the rows are cleared');
    const count = view.calls.length;
    await view.poll(3);
    assert.equal(view.calls.length, count);
});

test('a failed call keeps the rows, sets data-state stale and shows the last successful check once', async (t) => {
    const view = harness(t);
    view.state.get = item(['kept 1', 'kept 2']);
    await view.open();
    const checked = new Date(2026, 11, 3, 12, 1, 7).toLocaleTimeString();
    view.state.getResponder = () => Promise.reject(new Error('private details must not reach the UI'));
    view.setClock(new Date(2026, 11, 3, 12, 30, 0));
    await view.poll();
    assert.deepEqual(view.texts(), ['kept 1', 'kept 2']);
    assert.equal(view.el('viewport').dataset.state, 'stale');
    assert.equal(view.statuses.at(-1), staleMessage(checked));
    assert.equal(view.statuses.at(-1), `Agent log refresh failed. Records may be stale; last successful check ${checked}. Retrying automatically.`);
    assert.doesNotMatch(view.statuses.join('\n'), /private details/);
    const count = view.statuses.length;
    view.setClock(new Date(2026, 11, 3, 12, 40, 0));
    await view.poll(2);
    assert.equal(view.statuses.length, count, 'repeated failures keep the status text and the original check time');
    view.state.getResponder = null;
    view.state.get = item(['kept 1', 'kept 2', 'fresh']);
    await view.poll();
    assert.equal(view.el('viewport').dataset.state, 'populated');
    assert.deepEqual(view.texts(), ['kept 1', 'kept 2', 'fresh']);
    assert.match(view.statuses.at(-1), /^Following explorer/);
});

test('a failed first read shows an error notice and recovers on a later poll', async (t) => {
    const view = harness(t);
    view.state.getResponder = () => Promise.reject(new Error('offline'));
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'error');
    assert.equal(view.el('notice').textContent, LOG_FAILED_MESSAGE);
    view.state.getResponder = null;
    view.state.get = item(['now loaded']);
    await view.poll();
    assert.deepEqual(view.texts(), ['now loaded']);
    assert.equal(view.el('viewport').dataset.state, 'populated');
});

test('a malformed read response is a failure, not an empty log', async (t) => {
    const view = harness(t);
    view.state.get = item(['kept']);
    await view.open();
    view.state.getResponder = () => ({ ok: true, supported: true, agent: AGENTS[0], item: { state: 'available' } });
    await view.poll();
    assert.deepEqual(view.texts(), ['kept']);
    assert.equal(view.el('viewport').dataset.state, 'stale');
});

test('a list failure is shown, polling retries the list, and a failing Reload keeps the picker', async (t) => {
    const view = harness(t);
    let failing = true;
    view.state.list = () => (failing ? Promise.reject(new Error('registry details')) : { ok: true, supported: true, agents: AGENTS });
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'error');
    assert.equal(view.el('notice').textContent, LIST_FAILED_MESSAGE);
    assert.equal(view.calls_(GET).length, 0, 'no read without a selected agent');
    failing = false;
    view.state.get = item(['loaded']);
    await view.poll();
    assert.deepEqual(view.texts(), ['loaded']);
    assert.equal(view.options().length, 3);
    failing = true;
    view.el('reload').fire('click');
    await flush();
    assert.equal(view.options().length, 3, 'the picker keeps its last list');
    assert.equal(view.el('viewport').dataset.state, 'stale');
    assert.deepEqual(view.texts(), ['loaded']);
});

test('an empty list shows the no-agents notice and keeps checking the list', async (t) => {
    const view = harness(t, { agents: [] });
    await view.open();
    assert.equal(view.el('viewport').dataset.state, 'no-agents');
    assert.equal(view.el('notice').textContent, NO_AGENTS_MESSAGE);
    assert.equal(view.calls_(GET).length, 0, 'never reads with an empty id');
    view.state.agents = AGENTS;
    view.state.get = item(['first line']);
    await view.poll();
    assert.deepEqual(view.texts(), ['first line']);
    assert.equal(view.el('agents').value, AGENTS[0].id);
});

test('agent_not_found refreshes the list and the picker no longer offers the removed agent', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    assert.equal(view.calls_(LIST).length, 1);
    view.state.agents = AGENTS.slice(1);
    view.state.getResponder = () => ({ ok: true, supported: true, agent: null, item: unavailable('agent_not_found', { retryable: false }) });
    await view.poll();
    assert.equal(view.calls_(LIST).length, 2, 'the list was refreshed');
    assert.equal(view.el('viewport').dataset.state, 'unavailable');
    assert.equal(view.statuses.at(-1), REASON_COPY.agent_not_found);
    assert.deepEqual(view.options().map((option) => option.value), ['', AGENTS[1].id, 'sandboxed_agent']);
    assert.equal(view.el('agents').value, '', 'a placeholder, never a different agent');
    assert.equal(view.options()[0].disabled, true);
    const pickerMutations = view.el('agents').mutations;
    await view.poll(4);
    assert.equal(view.calls_(LIST).length, 2, 'the list is refreshed once on entering the state, not on every poll');
    assert.equal(view.calls_(GET).length, 6, 'the read itself keeps polling');
    assert.equal(view.el('agents').mutations, pickerMutations, 'the picker is not rebuilt under the user');
    view.state.getResponder = null;
    view.state.get = item(['registered again']);
    view.state.agents = AGENTS;
    await view.poll();
    assert.equal(view.calls_(LIST).length, 3, 'one more refresh when the agent becomes readable again');
    assert.equal(view.el('agents').value, AGENTS[0].id);
    assert.deepEqual(view.texts(), ['registered again']);
    await view.poll(2);
    assert.equal(view.calls_(LIST).length, 3);
});

test('a different non-null source id resets the window and says so; startup to runtime does not', async (t) => {
    const view = harness(t);
    view.state.get = item(['old 1', 'old 2'], { sourceId: 'oci:aaaaaaaaaaaa' });
    await view.open();
    const oldRows = view.rows().slice();
    view.state.get = item(['old 2', 'new 1'], { sourceId: 'oci:bbbbbbbbbbbb' });
    await view.poll();
    const note = instanceMessage(new Date(2026, 11, 3, 12, 1, 7).toLocaleTimeString());
    assert.deepEqual(view.texts(), ['old 2', 'new 1'], 'the window is replaced, not reconciled');
    assert.ok(!view.rows().includes(oldRows[1]));
    assert.equal(view.el('instance').textContent, note);
    assert.equal(view.el('instance').hidden, false);
    assert.equal(view.statuses.at(-1), note);
    view.state.get = item(['old 2', 'new 1'], { sourceId: 'oci:bbbbbbbbbbbb' });
    await view.poll();
    assert.match(view.statuses.at(-1), /^Following /, 'the status returns to following on the next poll');
    assert.equal(view.el('instance').textContent, note, 'the note stays until the selection changes');
});

test('a startup source followed by runtime output keeps the window and shows no new-instance note', async (t) => {
    const view = harness(t);
    view.state.get = item(['boot a', 'boot b'], { state: 'starting', kind: 'startup', sourceId: 'startup:run-1', running: null });
    await view.open();
    const rows = view.rows().slice();
    view.state.get = item(['boot a', 'boot b', 'listening'], { sourceId: 'oci:cccccccccccc' });
    await view.poll();
    assert.deepEqual(view.texts(), ['boot a', 'boot b', 'listening']);
    assert.equal(view.rows()[0], rows[0], 'rows are kept');
    assert.equal(view.el('instance').hidden, true);
    assert.equal(view.el('instance').textContent, '');
    assert.match(view.statuses.at(-1), /^Following /);
});

test('the previous non-null source id is compared across a read that has none', async (t) => {
    const view = harness(t);
    view.state.get = item(['a'], { sourceId: 'oci:aaaaaaaaaaaa' });
    await view.open();
    view.state.get = unavailable('container_missing');
    await view.poll();
    view.state.get = item(['b'], { sourceId: 'oci:bbbbbbbbbbbb' });
    await view.poll();
    assert.equal(view.el('instance').hidden, false);
    assert.deepEqual(view.texts(), ['b']);
});

test('Lines sends a number and keeps polling with the new size; Reload keeps rows while it refreshes', async (t) => {
    const view = harness(t);
    view.state.get = item(['a', 'b']);
    await view.open();
    view.el('lines').value = '1000';
    view.el('lines').fire('change');
    await flush();
    const last = view.calls_(GET).at(-1);
    assert.equal(last.args.lines, 1000);
    assert.equal(typeof last.args.lines, 'number');
    assert.deepEqual(view.texts(), ['a', 'b']);
    await view.poll();
    assert.equal(view.calls_(GET).at(-1).args.lines, 1000);

    const pending = deferred();
    view.state.getResponder = () => pending.promise;
    view.el('reload').fire('click');
    await flush();
    assert.equal(view.calls_(LIST).length, 2, 'Reload refreshes the list');
    assert.deepEqual(view.texts(), ['a', 'b'], 'rows stay while the read is pending');
    assert.equal(view.el('viewport').dataset.state, 'populated', 'no loading flash');
    pending.resolve({ ok: true, supported: true, agent: AGENTS[0], item: item(['a', 'b', 'c']) });
    await flush();
    assert.deepEqual(view.texts(), ['a', 'b', 'c']);
});

test('stop aborts the in-flight read, bumps the generation, ignores late responses and clears timers and listeners', async (t) => {
    const view = harness(t);
    const pending = deferred();
    view.state.getResponder = () => pending.promise;
    await view.open();
    assert.equal(view.fakeDocument.listenerCount('visibilitychange'), 1);
    const generation = view.logs.generation;
    const signal = view.calls_(GET)[0].signal;
    view.el('search').value = 'x';
    view.el('search').fire('input');
    view.logs.stop();
    assert.equal(signal.aborted, true);
    assert.ok(view.logs.generation > generation);
    assert.equal(view.fakeDocument.listenerCount('visibilitychange'), 0);
    pending.resolve({ ok: true, supported: true, agent: AGENTS[0], item: item(['late']) });
    await flush();
    assert.deepEqual(view.texts(), []);
    const count = view.calls.length;
    await view.poll(3);
    assert.equal(view.calls.length, count, 'no timer survives stop');
    assert.equal(view.logs.searchTimer, null, 'the pending search debounce is cleared');
    assert.equal(view.el('counter').textContent, '');
});

test('stop during the wait between polls ends the loop', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    view.logs.stop();
    const count = view.calls.length;
    await view.poll(3);
    assert.equal(view.calls.length, count);
});

test('polling pauses while the page is hidden and resumes when it is visible again', async (t) => {
    const view = harness(t);
    view.state.get = item(['a']);
    await view.open();
    view.fakeDocument.visibilityState = 'hidden';
    const count = view.calls.length;
    await view.poll(3);
    assert.equal(view.calls.length, count, 'no reads while hidden');
    view.fakeDocument.visibilityState = 'visible';
    view.fakeDocument.dispatch('visibilitychange');
    await flush();
    assert.equal(view.calls.length, count + 1, 'becoming visible reads at once');
    await view.poll();
    assert.equal(view.calls.length, count + 2);
});

test('Jump to latest appears after scrolling up, counts new lines, and returns to the bottom', async (t) => {
    const view = harness(t);
    view.state.get = item(['a', 'b']);
    await view.open();
    const viewport = view.el('viewport');
    const bottom = viewport.scrollHeight - viewport.clientHeight;
    assert.equal(viewport.scrollTop, bottom, 'pinned to the bottom after the first load');
    assert.equal(view.el('jump').hidden, true);
    viewport.scrollTop = 200;
    viewport.fire('scroll');
    assert.equal(view.el('jump').hidden, false);
    view.state.get = item(['a', 'b', 'c', 'd']);
    await view.poll();
    assert.equal(viewport.scrollTop, 200, 'new lines do not move a view that was scrolled up');
    assert.equal(view.el('jump').textContent, 'Jump to latest (2)');
    view.el('jump').fire('click');
    assert.equal(viewport.scrollTop, bottom);
    assert.equal(view.el('jump').hidden, true);
    view.state.get = item(['a', 'b', 'c', 'd', 'e']);
    await view.poll();
    assert.equal(viewport.scrollTop, bottom, 'pinned again');
});

test('a match on a log that does not scroll does not leave Jump to latest showing', async (t) => {
    const view = harness(t);
    view.el('viewport').scrollHeight = 50;
    view.state.get = item(['hit a', 'hit b']);
    await view.open();
    await view.type('hit');
    view.key('Enter');
    assert.equal(view.rows()[1].scrolledIntoView, 1, 'the match is still scrolled to');
    assert.equal(view.el('jump').hidden, true);
    view.state.get = item(['hit a', 'hit b', 'hit c']);
    await view.poll();
    assert.equal(view.el('jump').hidden, true);
});

test('a match found while following is kept when new lines arrive without moving the current match', async (t) => {
    const view = harness(t);
    view.state.get = item(['hit a', 'plain', 'hit b']);
    await view.open();
    await view.type('hit');
    view.key('Enter');
    assert.equal(view.el('counter').textContent, '2 of 2 lines');
    view.state.get = item(['hit a', 'plain', 'hit b', 'hit c']);
    await view.poll();
    assert.equal(view.el('counter').textContent, '2 of 3 lines');
    assert.equal(view.rows()[2].dataset.current, 'true');
    assert.equal(view.marks(view.rows()[3]).length, 1, 'new rows are highlighted on arrival');
});

// The six optional controls: each has its own test and the core tests above never needed their elements.

test('stream filter is shown only when streams are reported and hides rows of the other stream', async (t) => {
    const view = harness(t, { extras: true });
    const rows = [
        { time: '2026-12-03T11:49:43.108629000+02:00', stream: 'stdout', text: 'out line' },
        { time: '2026-12-03T11:49:44.108629000+02:00', stream: 'stderr', text: 'err line' },
        { time: '2026-12-03T11:49:45.108629000+02:00', stream: 'stdout', text: 'out line 2' },
    ];
    view.state.get = item(rows, { capabilities: RUNTIME_CAPABILITIES });
    await view.open();
    assert.equal(view.el('streams').hidden, false);
    assert.equal(view.rows()[1].dataset.stream, 'stderr');
    view.el('stream-stderr').fire('click');
    assert.deepEqual(view.rows().map((row) => row.hidden), [true, false, true]);
    assert.equal(view.el('stream-stderr').getAttribute('aria-pressed'), 'true');
    assert.equal(view.el('stream-all').getAttribute('aria-pressed'), 'false');
    await view.type('line');
    assert.equal(view.el('counter').textContent, '1 of 1 lines', 'hidden rows are not match stops');
    view.el('stream-all').fire('click');
    assert.deepEqual(view.rows().map((row) => row.hidden), [false, false, false]);
    assert.equal(view.el('counter').textContent, '2 of 3 lines', 'the current match stays the same line');
    view.el('stream-stdout').fire('click');
    view.state.get = item([{ text: 'plain only' }]);
    await view.poll();
    assert.equal(view.el('streams').hidden, true, 'no streams reported, no filter');
    assert.equal(view.el('stream-all').getAttribute('aria-pressed'), 'true', 'the filter falls back to All');
    assert.equal(view.rows()[0].hidden, false);
});

test('a transient error keeps the stream filter, the timestamps control and the meta line', async (t) => {
    const view = harness(t, { extras: true });
    const time = '2026-12-03T11:49:43.108629000+02:00';
    const rows = [{ time, stream: 'stdout', text: 'out' }, { time, stream: 'stderr', text: 'err' }];
    view.state.get = item(rows, { capabilities: RUNTIME_CAPABILITIES });
    await view.open();
    view.el('stream-stderr').fire('click');
    const meta = view.el('meta').textContent;
    assert.match(meta, /container output/);
    for (const reason of ['busy', 'timeout']) {
        view.state.get = unavailable(reason, { state: 'error' });
        await view.poll();
        assert.equal(view.el('viewport').dataset.state, 'stale');
        assert.equal(view.el('streams').hidden, false, `${reason} keeps the stream filter`);
        assert.equal(view.el('timestamps').hidden, false, `${reason} keeps the timestamps control`);
        assert.equal(view.el('stream-stderr').getAttribute('aria-pressed'), 'true');
        assert.deepEqual(view.rows().map((row) => row.hidden), [true, false]);
        assert.equal(view.el('meta').textContent, meta);
    }
    view.state.get = item(rows, { capabilities: RUNTIME_CAPABILITIES });
    await view.poll();
    assert.equal(view.el('viewport').dataset.state, 'populated');
    assert.equal(view.el('stream-stderr').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(view.rows().map((row) => row.hidden), [true, false]);
});

test('Only matches hides the other rows and does nothing without a query', async (t) => {
    const view = harness(t, { extras: true });
    view.state.get = item(['alpha', 'beta', 'alphabet']);
    await view.open();
    view.el('only-matches').fire('click');
    assert.equal(view.el('only-matches').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(view.rows().map((row) => row.hidden), [false, false, false], 'without a query everything is shown');
    await view.type('alpha');
    assert.deepEqual(view.rows().map((row) => row.hidden), [false, true, false]);
    view.state.get = item(['alpha', 'beta', 'alphabet', 'gamma', 'alpha again']);
    await view.poll();
    assert.deepEqual(view.rows().map((row) => row.hidden), [false, true, false, true, false], 'new rows follow the filter');
    view.el('only-matches').fire('click');
    assert.deepEqual(view.rows().map((row) => row.hidden), [false, false, false, false, false]);
    assert.equal(view.el('only-matches').getAttribute('aria-pressed'), 'false');
});

test('Wrap is on by default and toggles the viewport wrap flag', async (t) => {
    const view = harness(t, { extras: true });
    await view.open();
    assert.equal(view.el('viewport').dataset.wrap, 'true');
    assert.equal(view.el('wrap').getAttribute('aria-pressed'), 'true');
    view.el('wrap').fire('click');
    assert.equal(view.el('viewport').dataset.wrap, 'false');
    assert.equal(view.el('wrap').getAttribute('aria-pressed'), 'false');
    view.el('wrap').fire('click');
    assert.equal(view.el('viewport').dataset.wrap, 'true');
});

test('Timestamps is shown only when reported, is off by default and shows the engine time of day', async (t) => {
    const view = harness(t, { extras: true });
    const time = '2026-12-03T11:49:43.108629000+02:00';
    view.state.get = item([{ time, stream: 'stdout', text: 'hello' }], { capabilities: RUNTIME_CAPABILITIES });
    await view.open();
    assert.equal(view.el('timestamps').hidden, false);
    assert.equal(view.el('timestamps').getAttribute('aria-pressed'), 'false');
    assert.equal(view.el('viewport').dataset.timestamps, 'false');
    const [stamp] = view.rows()[0].children;
    assert.equal(stamp.className, 'agent-log-time');
    const local = new Date(Date.UTC(2026, 11, 3, 9, 49, 43));
    const pad = (value) => String(value).padStart(2, '0');
    assert.equal(stamp.textContent, `${pad(local.getHours())}:${pad(local.getMinutes())}:${pad(local.getSeconds())}`, 'the viewer\'s local time');
    assert.equal(stamp.title, time, 'the exact engine time stays available');
    view.el('timestamps').fire('click');
    assert.equal(view.el('viewport').dataset.timestamps, 'true');
    assert.equal(view.el('timestamps').getAttribute('aria-pressed'), 'true');
    assert.equal(view.rowText(view.rows()[0]), 'hello', 'the time never becomes part of the text');
    view.state.get = item(['sandbox line']);
    await view.poll();
    assert.equal(view.el('timestamps').hidden, true);
    assert.equal(view.el('viewport').dataset.timestamps, 'false', 'no timestamps without the capability');
});

test('Copy puts the visible lines on the clipboard and reports the count', async (t) => {
    const view = harness(t, { extras: true });
    const time = '2026-12-03T11:49:43.108629000+02:00';
    view.state.get = item([
        { time, stream: 'stdout', text: 'one' },
        { time, stream: 'stderr', text: 'two' },
        { time, stream: 'stdout', text: 'three' },
    ], { capabilities: RUNTIME_CAPABILITIES });
    await view.open();
    view.el('copy').fire('click');
    await flush();
    assert.deepEqual(view.copied, ['one\ntwo\nthree']);
    assert.equal(view.statuses.at(-1), 'Copied 3 lines.');
    view.el('stream-stdout').fire('click');
    view.el('timestamps').fire('click');
    view.el('copy').fire('click');
    await flush();
    assert.equal(view.copied.at(-1), `${time}  one\n${time}  three`, 'Copy keeps the full original timestamp');
    assert.equal(view.statuses.at(-1), 'Copied 2 lines.');
});

test('Copy failure is reported without raw errors', async (t) => {
    const view = harness(t, { extras: true, clipboardFails: true });
    view.state.get = item(['one']);
    await view.open();
    view.el('copy').fire('click');
    await flush();
    assert.match(view.statuses.at(-1), /^Copy failed\./);
    assert.doesNotMatch(view.statuses.at(-1), /denied/);
});

test('Download saves the visible lines under <label>-<YYYYMMDD-HHMMSS>.log from memory', async (t) => {
    const view = harness(t, { extras: true });
    view.state.get = item(['one', 'two']);
    await view.open();
    view.el('download').fire('click');
    assert.deepEqual(view.saved, [{ name: 'explorer-20261203-120107.log', text: 'one\ntwo\n' }]);
    assert.equal(view.statuses.at(-1), 'Saved 2 lines to explorer-20261203-120107.log.');
    view.el('agents').value = AGENTS[1].id;
    view.el('agents').fire('change');
    await flush();
    view.el('download').fire('click');
    assert.equal(view.saved.at(-1).name, 'bizanso-canary-20261203-120107.log');
});

// Static checks of the markup, the stylesheet and the sources.

test('the panel carries the masking notice and every control the controller looks up', () => {
    const html = fs.readFileSync(path.join(componentDir, 'workspace-monitor-dashboard.html'), 'utf8');
    assert.equal(MASKING_NOTICE, 'Output is shown with basic masking only. Treat it as sensitive: some secrets may still be visible.');
    assert.ok(html.includes(MASKING_NOTICE), 'the panel shows the masking notice');
    assert.match(html, /data-panel="agents"/);
    assert.match(html, /data-local-action="selectTab agents"[\s\S]*data-tab="agents"[\s\S]*>Agent Logs\s*</);
    assert.ok(html.indexOf('data-panel="agents"') > html.indexOf('data-panel="router"'));
    assert.ok(html.indexOf('data-panel="agents"') < html.indexOf('data-panel="policy"'));
    assert.ok(html.indexOf('data-tab="agents"') > html.indexOf('data-tab="router"'));
    assert.ok(html.indexOf('data-tab="agents"') < html.indexOf('data-tab="policy"'));
    for (const role of [...CORE_ROLES, ...EXTRA_ROLES]) {
        assert.ok(html.includes(`data-role="agent-log-${role}"`), `missing control ${role}`);
    }
    assert.match(html, /data-role="agent-log-search"[^>]*placeholder="Search loaded lines"/);
    assert.match(html, /data-role="agent-log-viewport"[^>]*role="log"[^>]*aria-live="off"/);
    assert.match(html, /data-role="agent-log-counter"[^>]*aria-live="polite"|aria-live="polite"[^>]*data-role="agent-log-counter"/);
    for (const role of ['stream-all', 'only-matches', 'wrap', 'timestamps', 'pause']) {
        assert.match(html, new RegExp(`data-role="agent-log-${role}"[^>]*aria-pressed=`));
    }
    assert.match(html, /<div class="status visible" data-role="status" role="status" aria-live="polite">/);
    assert.doesNotMatch(html, /restart/i);
});

test('the stylesheet gives rows an intrinsic size and the monospace token, and uses tokens only', () => {
    const css = fs.readFileSync(path.join(componentDir, 'workspace-monitor-dashboard.css'), 'utf8');
    const rowRule = css.match(/workspace-monitor-dashboard \.agent-log-row \{[^}]*\}/)?.[0] ?? '';
    assert.match(rowRule, /content-visibility:\s*auto/);
    assert.match(rowRule, /contain-intrinsic-size:\s*auto 20px/);
    assert.match(rowRule, /font-family:\s*var\(--mono-font\)/);
    assert.match(css, /contain-intrinsic-size/);
    assert.match(css, /var\(--mono-font\)/);
    assert.match(css, /\.agent-log-row\[data-stream="stderr"\]\s*\{\s*border-left-color:\s*var\(--red\);/);
    assert.match(rowRule, /border-left:\s*2px solid transparent/);
    const agentRules = css.slice(css.indexOf('data-panel="agents"'));
    assert.doesNotMatch(agentRules, /#[0-9a-f]{3,8}\b/i);
    for (const selector of css.match(/^[^\s@}/][^{]*(?=\{)/gm) ?? []) {
        for (const part of selector.split(',')) {
            const trimmed = part.trim();
            if (trimmed) assert.ok(trimmed.startsWith('workspace-monitor-dashboard'), `unscoped selector: ${trimmed}`);
        }
    }
    const narrow = css.slice(css.indexOf('@media (max-width: 700px)'));
    // A fake DOM cannot lay anything out. These lines only pin the source rules that keep the log view usable.
    assert.match(narrow, /\.log-toolbar\.agent-log-toolbar > select,\s*workspace-monitor-dashboard \.log-toolbar\.agent-log-toolbar > input \{\s*flex: 1 1 100%;/);
    assert.match(narrow, /\.agent-log-view \{[^}]*min-height: 240px;/);
    assert.doesNotMatch(narrow, /agent-log-options \{[^}]*flex-direction: column/, 'buttons wrap at natural width, not one per line');
    assert.match(css, /@media \(max-width: 700px\)[\s\S]*\.monitor-panel\[data-panel="agents"\]:not\(\[hidden\]\) \{\s*overflow: auto;/);
});

test('the Agent Logs modules never use innerHTML or other markup-parsing APIs, and never say restart', () => {
    for (const name of ['workspace-monitor-agent-logs.js', 'workspace-monitor-agent-log-model.js']) {
        const source = fs.readFileSync(path.join(componentDir, name), 'utf8');
        assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/, name);
        assert.doesNotMatch(source, /restart/i, name);
    }
});

test('the dashboard wires the controller into render, tab selection and stop', () => {
    const source = fs.readFileSync(path.join(componentDir, 'workspace-monitor-dashboard.js'), 'utf8');
    assert.match(source, /import \{ WorkspaceMonitorAgentLogs \} from '\.\/workspace-monitor-agent-logs\.js'/);
    assert.match(source, /this\.agentLogs = new WorkspaceMonitorAgentLogs\(element, \{\s*callMonitor,/);
    assert.match(source, /this\.agentLogs\.initialize\(\)/);
    assert.match(source, /if \(tab === 'agents'\) void this\.agentLogs\.start\(\)/);
    assert.match(source, /this\.logs\.stop\(\);\s*this\.agentLogs\.stop\(\);/);
});
