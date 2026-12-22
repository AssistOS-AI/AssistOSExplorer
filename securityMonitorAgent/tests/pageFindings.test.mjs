import assert from 'node:assert/strict';
import test from 'node:test';

import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { healthConditions } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { Element, deferred, finding, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

const ALLOWED_TAGS = new Set(['tr', 'td', 'span', 'button', 'dl', 'dt', 'dd', 'section', 'h2', 'h3', 'h4', 'header', 'pre', 'p', 'ul', 'li', 'textarea']);

function stopAnswer(args) {
    if (args.action === 'stop_requested') return { requestId: 'request-1', finding: { agent: finding().agent, stop: { requestId: 'request-1', target: finding().owner } } };
    return { ok: true, applied: true };
}

function setup(t, { findings = [finding()], callMonitor, disable } = {}) {
    const created = installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article', 'findings-pager': 'div' });
    const statuses = [];
    const calls = [];
    const state = { findings };
    const view = new SecurityMonitorFindings(root, {
        callMonitor: callMonitor || (async (name, args) => {
            calls.push([name, args]);
            if (name === 'security_monitor_findings_list') return { ok: true, findings: state.findings.filter((item) => item.status === args.status) };
            return stopAnswer(args);
        }),
        disable: disable || (async () => ({ status: 200, ok: true, data: { ok: true } })),
        setStatus: (message) => statuses.push(message),
        schedule: () => 0,
        unschedule: () => {},
    });
    view.initialize();
    t.after(() => view.deactivate());
    return { view, root, created, statuses, calls, state, detail: root.byRole('finding-detail'), rows: root.byRole('findings-rows') };
}

async function select(env, id = 'f-1') {
    await env.view.load();
    env.view.open(id);
}

test('resource finding shows the process measurement, threshold and partial coverage', async (t) => {
    const sample = finding({ rule: 'resource-cpu', facts: { metric: 'cpu', value: 250, threshold: 200, unit: '%', sustainSeconds: 30, observedSeconds: 45, partial: true } });
    const env = setup(t, { findings: [sample] });
    await select(env);
    assert.match(env.detail.textContent, /CPU usage for PID \d+ reached at least 250 %\. The threshold was 200 %/);
    assert.match(env.detail.textContent, /above the threshold for 45 seconds/);
    assert.match(env.detail.textContent, /required duration 30 seconds/);
    assert.match(env.detail.textContent, /Only part of the measurement was available/);
});

const HOSTILE = {
    name: '<img src=x onerror=alert(1)>',
    cmd: '<script>window.__pwned = 1</script> sh -c "</pre><script>alert(2)</script>"',
    exe: '/tmp/<svg onload=alert(3)>/run',
    sha: '<b>deadbeef</b>',
    title: '<h1>Finding</h1>',
    agent: 'Repo/<i>agent</i>',
    note: '<a href="javascript:alert(4)">click</a>',
    ai: '<iframe srcdoc="<script>alert(5)</script>"></iframe>',
    admin: '<button onclick=alert(6)>admin</button>',
};

function hostileFinding() {
    return finding({
        title: HOSTILE.title,
        agent: HOSTILE.agent,
        program: {
            ...finding().program,
            name: HOSTILE.name,
            cmd: { text: HOSTILE.cmd, rawLength: 99, args: 2, truncated: true },
            exe: { path: HOSTILE.exe, fingerprint: { sha256: HOSTILE.sha } },
            script: { status: 'found', path: HOSTILE.exe, pathWithheld: false },
        },
        owner: { ...finding().owner, agent: HOSTILE.agent, container: HOSTILE.name },
        notes: [{ at: '2026-12-11T10:00:00Z', by: HOSTILE.admin, text: HOSTILE.note }],
        scan: { state: 'match', matches: [{ rule: HOSTILE.name }] },
        ai: { risk: 'high', explanation: HOSTILE.ai },
        email: { state: 'sent', reason: HOSTILE.ai },
        stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: HOSTILE.admin, outcome: '', outcomeAt: null },
    });
}

test('A26: HTML and script text in names, command lines, paths, notes and explanations renders as text and nothing executes', async (t) => {
    globalThis.__pwned = undefined;
    const env = setup(t, { findings: [hostileFinding()] });
    await select(env);
    // The fake DOM throws on innerHTML, outerHTML and insertAdjacentHTML: reaching here means no markup was written.
    const detail = env.detail.textContent;
    for (const payload of [HOSTILE.name, HOSTILE.cmd, HOSTILE.exe, HOSTILE.sha, HOSTILE.title, HOSTILE.note, HOSTILE.ai, HOSTILE.admin]) {
        assert.ok(detail.includes(payload), `shown as text: ${payload}`);
    }
    assert.equal(env.detail.byRole('command-line').textContent, HOSTILE.cmd, 'the command line is shown exactly as published');
    assert.ok(env.rows.textContent.includes(HOSTILE.name), 'the list shows the name as text');
    assert.ok(env.rows.textContent.includes(HOSTILE.title));
    assert.equal(globalThis.__pwned, undefined);
});

test('A26: every element the page creates is a plain structural tag and no attribute carries agent text', async (t) => {
    const env = setup(t, { findings: [hostileFinding()] });
    await select(env);
    const tags = new Set(env.created.map((element) => element.tagName));
    for (const tag of tags) assert.ok(ALLOWED_TAGS.has(tag), `unexpected element <${tag}>`);
    for (const element of env.created) {
        for (const [name, value] of element.attributes) {
            assert.doesNotMatch(value, /[<>]/, `attribute ${name} of <${element.tagName}>`);
            assert.doesNotMatch(name, /^(on|href|src|style)/i);
        }
        for (const [name, value] of Object.entries(element.dataset)) assert.doesNotMatch(String(value), /[<>]/, `data-${name}`);
        assert.doesNotMatch(element.className, /[<>]/);
        assert.doesNotMatch(element.title || '', /[<>]/);
    }
    assert.ok(env.created.every((element) => element instanceof Element));
});

test('A26: text is not interpreted when the page renders it again after a refresh', async (t) => {
    const env = setup(t, { findings: [hostileFinding()] });
    await select(env);
    await env.view.load({ quiet: true });
    assert.ok(env.detail.textContent.includes(HOSTILE.cmd));
});

test('R7 explains the observed path and shows the previous example as plain text', async (t) => {
    const observed = '/usr/lib/git-core/git';
    const env = setup(t, { findings: [finding({ rule: 'R7', facts: {
        names: ['git'], reasons: ['known-name-other-path'], path: observed,
        comparisons: [{ name: 'git', knownPath: HOSTILE.exe }],
    } })] });
    await select(env);
    const why = env.detail.byRole('rule-reason');
    assert.ok(env.rows.byText('button', 'Known program name at a different path'));
    assert.ok(why.byText('h3', 'Why this was flagged'));
    assert.ok(why.byText('dd', observed));
    assert.ok(why.byText('dt', 'Earlier path for git'));
    assert.ok(why.byText('dd', HOSTILE.exe));
    assert.equal(why.querySelector('svg'), null);
});

test('R7 explains a system name outside standard folders even when the path is withheld', async (t) => {
    const env = setup(t, { findings: [finding({ rule: 'R7', program: { name: 'python', exe: { pathWithheld: true } },
        facts: { names: ['python'], reasons: ['system-name-outside-system-directory'], path: null } })] });
    await select(env);
    const why = env.detail.byRole('rule-reason');
    assert.match(why.textContent, /outside the standard system folders/);
    assert.ok(why.byText('dd', 'Withheld by Ploinky'));
    assert.doesNotMatch(why.textContent, /earlier path|fingerprint/i);
});

test('R7 explains a fingerprint difference separately from a path difference', async (t) => {
    const env = setup(t, { findings: [finding({ rule: 'R7', facts: {
        names: ['env'], reasons: ['known-name-other-fingerprint'], sha256: 'a'.repeat(64),
        comparisons: [{ name: 'env', knownSha256: 'b'.repeat(64) }],
    } })] });
    await select(env);
    const why = env.detail.byRole('rule-reason');
    assert.ok(why.byText('dd', 'a'.repeat(64)));
    assert.ok(why.byText('dd', 'b'.repeat(64)));
    assert.match(why.textContent, /differed from all fingerprints/);
    assert.doesNotMatch(why.textContent, /outside the standard system folders|earlier path/i);
});

// Stop button visibility, through the rendered detail.
async function detailFor(t, overrides) {
    const env = setup(t, { findings: [finding(overrides)] });
    await select(env);
    return env;
}

test('the expanded finding: a summary strip, the runtime apart from the program, identifiers in monospace, a marked High row', async (t) => {
    const env = await detailFor(t, {});
    const section = (name) => env.detail.find((element) => element.dataset.section === name);
    const facts = (name) => {
        const terms = section(name).find((element) => element.tagName === 'dl').children;
        return Object.fromEntries(terms.filter((term) => term.tagName === 'dt').map((term) => [term.textContent, terms[terms.indexOf(term) + 1]]));
    };
    const order = env.detail.children.map((child) => child.dataset.section || child.className);
    assert.deepEqual(order, ['sm-detail-head', 'overview', 'command', 'program', 'runtime', 'scan', 'ai', 'notes', 'stop']);
    const overview = facts('overview');
    assert.deepEqual(Object.keys(overview), ['Status', 'Rule', 'Times seen', 'First seen', 'Last seen']);
    assert.equal(overview.Status.textContent, 'Open');
    assert.match(section('overview').find((element) => element.tagName === 'dl').className, /sm-stats/);
    assert.equal(env.detail.find((element) => element.className === 'sm-detail-head').find((element) => element.className === 'status-badge'), null, 'the state is in the strip, not among the buttons');
    const runtime = facts('runtime');
    assert.deepEqual(Object.keys(runtime), ['Agent', 'Container', 'Instance', 'Image']);
    for (const name of ['Container', 'Instance', 'Image']) assert.equal(runtime[name].className, 'sm-id', name);
    assert.equal(runtime.Agent.className, '');
    const program = facts('program');
    assert.equal(program['Executable file'].className, 'sm-id');
    assert.equal(program['Executable SHA-256'].className, 'sm-id');
    assert.equal(program.Script.textContent, 'none found', 'a script that was not found is one line');
    assert.equal(program['Script file'], undefined);
    assert.equal(env.rows.children[1].className, 'sm-detail-row sm-detail-high');
    assert.match(section('stop').className, /sm-stop-available/);
});

test('a finding without a stop button gets no stop area, and a low finding no High mark', async (t) => {
    const env = await detailFor(t, { severity: 'low', agent: 'AchillesIDE/explorer', owner: { ...finding().owner, agent: 'AchillesIDE/explorer' } });
    const stop = env.detail.find((element) => element.dataset.section === 'stop');
    assert.doesNotMatch(stop.className, /sm-stop-available/);
    assert.ok(env.detail.byRole('stop-reason'));
    assert.equal(env.rows.children[1].className, 'sm-detail-row');
});

test('a stop that is already done leaves no danger area: there is nothing left to press', async (t) => {
    const done = { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcomeAt: '2026-12-11T10:30:02Z' };
    for (const stop of [{ ...done, outcome: 'disabled' }, { ...done, outcome: 'disabled', observed: 'new-instance' }, { ...done, outcome: 'stale_target' }, { ...done, outcome: 'instance_not_found' }]) {
        const env = await detailFor(t, { stop });
        const section = env.detail.find((element) => element.dataset.section === 'stop');
        assert.equal(env.detail.byRole('stop-button'), null, stop.outcome);
        assert.doesNotMatch(section.className, /sm-stop-available/, `${stop.outcome}${stop.observed ? ' (observed)' : ''}`);
    }
});

test('an ordinary agent\'s finding shows the "Disable agent" button', async (t) => {
    const env = await detailFor(t, {});
    assert.ok(env.detail.byRole('stop-button'));
    assert.equal(env.detail.byRole('stop-reason'), null);
});

test('no button for Explorer, UserPersisto, the monitor, Ploinky, unknown owners or canary containers, and the page says why', async (t) => {
    const cases = [
        [{ agent: 'AchillesIDE/explorer', owner: { ...finding().owner, agent: 'AchillesIDE/explorer' } }, /Explorer/],
        [{ agent: 'AchillesIDE/userPersistoAgent', owner: { ...finding().owner, agent: 'AchillesIDE/userPersistoAgent' } }, /sign-in/],
        [{ agent: 'AchillesIDE/securityMonitorAgent', owner: { ...finding().owner, agent: 'AchillesIDE/securityMonitorAgent' } }, /Security Monitor/],
        [{ agent: 'ploinky', owner: { kind: 'ploinky' } }, /Ploinky itself/],
        [{ agent: 'unknown', owner: { kind: 'unknown' } }, /could not tell which agent/],
        [{ owner: { ...finding().owner, canary: true } }, /canary/],
        [{ owner: { ...finding().owner, instance: '' } }, /does not name the agent instance/],
    ];
    for (const [overrides, reason] of cases) {
        const env = await detailFor(t, overrides);
        assert.equal(env.detail.byRole('stop-button'), null, JSON.stringify(overrides.agent));
        assert.match(env.detail.byRole('stop-reason').textContent, reason);
    }
});

test('the other commands of a finding are shown as text, with their times and a note when some are missing', async (t) => {
    const hostile = 'bash -c <img src=x onerror=alert(1)>';
    const commands = [{ text: hostile, partial: false, firstAt: 1_765_449_000_000, lastAt: 1_765_449_060_000 }, { text: '', partial: true, firstAt: 1_765_449_000_000, lastAt: 1_765_449_000_000 }];
    const env = await detailFor(t, { rule: 'R10', commands, moreCommands: true });
    const section = env.detail.byRole('other-commands');
    assert.match(section.textContent, /Other commands since this finding was last closed/);
    assert.ok(section.textContent.includes(hostile));
    assert.match(section.textContent, /2025-12-11 10:30:00 UTC/);
    assert.match(section.textContent, /\(not published\)/);
    assert.match(section.textContent, /incomplete/);
    assert.match(section.textContent, /More commands ran than are listed/);
    for (const element of env.created) for (const [, value] of element.attributes) assert.ok(!String(value).includes('onerror'));
    assert.equal((await detailFor(t, {})).detail.byRole('other-commands'), null);
});

test('a resource alert says how to silence a program for good', async (t) => {
    const env = await detailFor(t, { rule: 'resource-memory', facts: { metric: 'memory', value: 500, threshold: 100, unit: 'MiB' } });
    assert.match(env.detail.textContent, /opens again when a process that started later/);
    assert.match(env.detail.textContent, /mark it as a false positive or add an exception for this rule/);
});

test('a finding that records "outcome unknown" shows it after a reload, and offers the button again', async (t) => {
    const env = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: '', outcomeAt: null } });
    assert.match(env.detail.byRole('stop-state').textContent, /Stop requested 2026-12-11 10:30:00 UTC by alice; outcome unknown/);
    assert.ok(env.detail.byRole('stop-button'));
    const expired = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: null, outcomeAt: null, expiredAt: 1 } });
    assert.match(expired.detail.byRole('stop-state').textContent, /outcome unknown\. The monitor stopped waiting for it/);
    assert.ok(expired.detail.byRole('stop-button'));
});

test('a stop of an earlier instance does not take the button from a finding that opened again for another one', async (t) => {
    for (const outcome of ['disabled', 'stale_target', 'instance_not_found']) {
        const stop = { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome, outcomeAt: '2026-12-11T10:30:02Z', target: finding().owner };
        const same = await detailFor(t, { stop });
        assert.equal(same.detail.byRole('stop-button'), null, outcome);
        const other = await detailFor(t, { stop, owner: { ...finding().owner, instance: 'inst-2' } });
        assert.ok(other.detail.byRole('stop-button'), outcome);
        assert.ok(other.detail.byRole('stop-state'), 'the earlier stop stays readable');
    }
});

test('a finding already disabled, or recorded as about an earlier instance, offers no second press', async (t) => {
    const disabled = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'disabled', outcomeAt: '2026-12-11T10:30:02Z' } });
    assert.equal(disabled.detail.byRole('stop-button'), null);
    assert.match(disabled.detail.byRole('stop-state').textContent, /Disabled 2026-12-11 10:30:02 UTC by alice/);
    const stale = await detailFor(t, { stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: 'stale_target', outcomeAt: '2026-12-11T10:30:02Z' } });
    assert.equal(stale.detail.byRole('stop-button'), null);
    assert.match(stale.detail.byRole('stop-state').textContent, /earlier instance of the agent/);
});

// The press, end to end through the page: confirm, audit, Marketplace, outcome.
test('pressing the button asks for confirmation first and sends nothing until it is given', async (t) => {
    const marketplace = [];
    const env = setup(t, { disable: async (body) => { marketplace.push(body); return { status: 200, ok: true, data: { ok: true } }; } });
    await select(env);
    await env.detail.byRole('stop-button').click();
    assert.ok(env.detail.byRole('stop-confirm'));
    assert.equal(env.calls.filter(([, args]) => args.action === 'stop_requested').length, 0);
    assert.deepEqual(marketplace, []);
    await env.detail.byText('button', 'Cancel').click();
    assert.ok(env.detail.byRole('stop-button'));
    assert.deepEqual(marketplace, []);
});

test('confirmed press: audit write, then the Marketplace call, then the outcome; the page shows the result', async (t) => {
    const order = [];
    const env = setup(t, {
        callMonitor: async (name, args) => {
            order.push(`${name}:${args.action || args.status}`);
            return name.endsWith('_list') ? { ok: true, findings: [finding()] } : stopAnswer(args);
        },
        disable: async (body) => { order.push(`marketplace:${body.action}`); return { status: 200, ok: true, data: { ok: true } }; },
    });
    await select(env);
    await env.detail.byRole('stop-button').click();
    await env.detail.byRole('stop-confirm').click();
    await flush();
    assert.deepEqual(order.filter((entry) => !entry.includes('findings_list')), [
        'security_monitor_finding_update:stop_requested', 'marketplace:disable_agent', 'security_monitor_finding_update:stop_outcome',
    ]);
    assert.match(env.statuses.at(-1), /Agent disabled/);
});

test('a stale_target answer shows that the finding is about an earlier instance and points to the Marketplace', async (t) => {
    const env = setup(t, { disable: async () => ({ status: 409, ok: false, data: { ok: false, error: 'stale_target' } }) });
    await select(env);
    await env.detail.byRole('stop-button').click();
    await env.detail.byRole('stop-confirm').click();
    await flush();
    const result = env.detail.byRole('stop-result');
    assert.match(result.textContent, /earlier instance of the agent/);
    assert.match(result.textContent, /Marketplace/);
});

test('agent_instance_not_found shows that the instance is no longer running', async (t) => {
    const env = setup(t, { disable: async () => ({ status: 409, ok: false, data: { ok: false, error: 'agent_instance_not_found' } }) });
    await select(env);
    await env.detail.byRole('stop-button').click();
    await env.detail.byRole('stop-confirm').click();
    await flush();
    assert.match(env.detail.byRole('stop-result').textContent, /no longer running/);
});

test('when the outcome cannot be written the page says the entry stays "outcome unknown"', async (t) => {
    const env = setup(t, {
        callMonitor: async (name, args) => {
            if (args.action === 'stop_outcome') throw new Error('monitor down');
            return name.endsWith('_list') ? { ok: true, findings: [finding({ stop: { requestedAt: '2026-12-11T10:30:00Z', requestedBy: 'alice', outcome: '', outcomeAt: null } })] } : stopAnswer(args);
        },
    });
    await select(env);
    await env.detail.byRole('stop-button').click();
    await env.detail.byRole('stop-confirm').click();
    await flush();
    assert.match(env.detail.byRole('stop-result').textContent, /Agent disabled/);
    assert.match(env.detail.byRole('stop-result').textContent, /outcome unknown/);
});

test('when the audit write fails nothing is sent to the Marketplace and the admin is told', async (t) => {
    const marketplace = [];
    const env = setup(t, {
        callMonitor: async (name, args) => {
            if (args.action === 'stop_requested') throw new Error('monitor down');
            return name.endsWith('_list') ? { ok: true, findings: [finding()] } : stopAnswer(args);
        },
        disable: async (body) => { marketplace.push(body); return { status: 200, ok: true, data: {} }; },
    });
    await select(env);
    await env.detail.byRole('stop-button').click();
    await env.detail.byRole('stop-confirm').click();
    await flush();
    assert.deepEqual(marketplace, []);
    assert.match(env.detail.byRole('stop-result').textContent, /nothing was sent to Ploinky/);
});

test('a second press while a stop is in flight is ignored; the flow finishes after the tab is hidden', async (t) => {
    const gate = deferred();
    const marketplace = [];
    const env = setup(t, { disable: async (body) => { marketplace.push(body); await gate.promise; return { status: 200, ok: true, data: { ok: true } }; } });
    await select(env);
    await env.detail.byRole('stop-button').click();
    const confirm = env.detail.byRole('stop-confirm');
    const first = confirm.click();
    await flush();
    assert.equal(env.detail.byRole('stop-confirm'), null, 'the confirm button is gone while the stop runs');
    await env.view.stop(env.view.selected());
    env.view.deactivate();
    gate.resolve();
    await first;
    await flush();
    assert.equal(marketplace.length, 1);
    assert.ok(env.calls.some(([, args]) => args.action === 'stop_outcome'), 'the outcome is written even though the tab was hidden');
});

// The list.
function mountRefusal(i, overrides = {}) {
    const which = i % 2 ? 'exe' : 'script';
    const agent = `Repo/agent${i % 19}`;
    const at = Date.UTC(2026, 11, 15, 13, 45, 8) + i * 100;
    const fingerprint = { unavailable: 'restricted', reason: 'mount origin could not be verified' };
    return finding({
        id: String(i + 1), agent, severity: 'medium', rule: 'scan-refused', facts: { which, reason: 'restricted' },
        title: 'File could not be scanned', firstAt: at, lastAt: at, count: 1,
        program: { name: 'node', [which]: { path: '/code/example', fingerprint } },
        owner: { ...finding().owner, agent }, scan: { state: 'refused', which, reason: 'restricted' },
        ...overrides,
    });
}

test('a shared mount failure is one expandable warning with all original actions and evidence', async (t) => {
    const burst = Array.from({ length: 296 }, (_, i) => mountRefusal(i));
    const env = setup(t, { findings: [finding({ id: 'high' }), ...burst, finding({ id: 'low', severity: 'low' })] });
    const original = structuredClone(env.state.findings);
    await env.view.load();
    const group = () => env.rows.children.find(row => row.dataset.coverageGroup);
    const ids = () => env.rows.children.map(row => row.dataset.findingId).filter(Boolean);
    assert.deepEqual(ids(), ['high', 'low']);
    assert.equal(env.rows.children.length, 3);
    assert.match(group().textContent, /296 findings.*19 agents/);
    assert.equal(group().querySelector('button').getAttribute('aria-expanded'), 'false');
    await group().click();
    assert.deepEqual(ids(), ['high', ...burst.map(f => f.id).reverse(), 'low']);
    assert.equal(group().querySelector('button').getAttribute('aria-expanded'), 'true');
    const member = () => env.rows.children.find(row => row.dataset.findingId === '296');
    await member().click();
    assert.equal(env.rows.children[3].byRole('finding-detail'), env.detail);
    assert.match(env.detail.textContent, /mount origin could not be verified/);
    assert.match(env.detail.textContent, /Automatic AI review skips/);
    const note = env.detail.querySelector('textarea');
    note.value = 'draft';
    await note.fire('input');
    await env.view.load({ quiet: true });
    assert.equal(env.detail.querySelector('textarea'), note);
    await env.detail.byRole('stop-button').click();
    assert.ok(env.detail.byRole('stop-confirm'));
    await group().click();
    assert.equal(env.detail.hidden, true);
    await group().click();
    await member().click();
    assert.equal(env.detail.querySelector('textarea').value, 'draft');
    assert.equal(env.detail.byRole('stop-confirm'), null);
    assert.deepEqual(env.state.findings, original);
    await env.detail.byText('button', 'Acknowledge').click();
    assert.deepEqual(env.calls.filter(([name]) => name === 'security_monitor_finding_update'),
        [['security_monitor_finding_update', { id: '296', action: 'acknowledge' }]]);
});

test('only matching mount evidence across agents groups, without chaining windows or hiding High findings', async (t) => {
    const companion = { rule: 'program-unverifiable', facts: { reason: 'known-path-fingerprint-unavailable' } };
    const base = mountRefusal(0).firstAt;
    const samples = [
        mountRefusal(0), mountRefusal(1, { ...companion, firstAt: base + 119_000 }),
        mountRefusal(2, { firstAt: base + 238_000 }), mountRefusal(3, { firstAt: base + 238_001, agent: 'Repo/agent2' }),
        mountRefusal(4, { severity: 'high' }), mountRefusal(5, { rule: 'R7' }),
        mountRefusal(6, { facts: { which: 'exe', reason: 'restricted' } }),
        mountRefusal(7, { facts: { which: 'invalid', reason: 'restricted' } }),
        mountRefusal(8, { facts: { which: 'script', reason: 'budget' } }),
        mountRefusal(9, { program: { exe: { fingerprint: { unavailable: 'restricted', reason: 'protected file' } } } }),
        mountRefusal(10, { ...companion, facts: { reason: 'known-path-unavailable-now-fingerprinted' } }),
        mountRefusal(11, { ...companion, program: { ...mountRefusal(11).program, script: { fingerprint: { unavailable: 'refused' } } } }),
        mountRefusal(12, { firstAt: null }), mountRefusal(13, { program: {} }),
        mountRefusal(14, { status: 'dismissed' }),
    ];
    const env = setup(t, { findings: samples });
    await env.view.load();
    const rows = env.rows.children;
    assert.equal(rows.filter(row => row.dataset.coverageGroup).length, 1);
    assert.match(rows.find(row => row.dataset.coverageGroup).textContent, /2 findings/);
    assert.deepEqual(new Set(rows.map(row => row.dataset.findingId).filter(Boolean)), new Set(samples.slice(2, -1).map(f => f.id)));
});

test('paging uses the last underlying ID and stale page replies cannot replace another filter', async (t) => {
    const burst = Array.from({ length: 500 }, (_, i) => mountRefusal(i)).reverse();
    const pending = deferred();
    const calls = [];
    let delay = false;
    const env = setup(t, { callMonitor: async (name, args) => {
        calls.push(args);
        if (args.status !== 'open') return { findings: [] };
        if (!args.before) return { findings: burst };
        if (delay) return pending.promise;
        return { findings: [finding({ id: '501', severity: 'low' })] };
    } });
    const pager = env.root.byRole('findings-pager');
    await env.view.load();
    assert.equal(env.rows.children.length, 1);
    assert.match(env.statuses.at(-1), /500 open findings on this page/);
    await pager.byText('button', 'Next').click();
    assert.deepEqual(calls[1], { status: 'open', limit: 500, before: '1' });
    assert.equal(env.rows.children[0].dataset.findingId, '501');
    assert.equal(pager.byText('button', 'Next').disabled, true);
    await env.view.load({ quiet: true });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], calls[1]);
    await pager.byText('button', 'Previous').click();
    delay = true;
    const waiting = pager.byText('button', 'Next').click();
    env.view.select('dismissed');
    pending.resolve({ findings: burst });
    await waiting;
    assert.deepEqual(calls.at(-1), { status: 'dismissed', limit: 500 });
    assert.equal(env.rows.children.length, 0);
    assert.equal(pager.hidden, true);
});

test('the list is filtered by status, sorted by severity, and shows an empty state', async (t) => {
    const env = setup(t, { findings: [
        finding({ id: 'low', severity: 'low' }), finding({ id: 'high', severity: 'high' }),
        finding({ id: 'ack', status: 'acknowledged' }), finding({ id: 'gone', status: 'dismissed' }),
    ] });
    await env.view.load();
    assert.deepEqual(env.rows.children.map((row) => row.dataset.findingId), ['high', 'low']);
    env.view.select('dismissed');
    await flush();
    assert.deepEqual(env.rows.children.map((row) => row.dataset.findingId), ['gone']);
    env.state.findings = [];
    env.view.select('acknowledged');
    await flush();
    assert.equal(env.root.byRole('findings-empty').hidden, false);
    assert.match(env.root.byRole('findings-empty').textContent, /No acknowledged findings/);
});

test('a tool that ignores the status filter cannot put a finding in the wrong list', async (t) => {
    const env = setup(t, { callMonitor: async () => ({ ok: true, findings: [finding({ id: 'a' }), finding({ id: 'b', status: 'dismissed' })] }) });
    await env.view.load();
    assert.deepEqual(env.rows.children.map((row) => row.dataset.findingId), ['a']);
});

test('acknowledge, dismiss and note call the update tool and add no state of their own', async (t) => {
    const env = setup(t);
    await select(env);
    await env.detail.byText('button', 'Acknowledge').click();
    await env.detail.byText('button', 'Dismiss').click();
    const area = env.detail.find((element) => element.tagName === 'textarea');
    area.value = 'checked with the owner';
    await area.fire('input');
    await env.detail.byText('button', 'Add note').click();
    await flush();
    const updates = env.calls.filter(([name]) => name === 'security_monitor_finding_update').map(([, args]) => args);
    assert.deepEqual(updates, [
        { id: 'f-1', action: 'acknowledge' }, { id: 'f-1', action: 'dismiss' }, { id: 'f-1', action: 'note', note: 'checked with the owner' },
    ]);
});

test('marking a false positive moves just that finding to its own filter and Reopen restores it', async (t) => {
    const item = finding();
    const other = finding({ id: 'f-2' });
    const updates = [];
    const env = setup(t, { callMonitor: async (name, args) => {
        if (name === 'security_monitor_findings_list') return { findings: [item, other].filter((f) => f.status === args.status) };
        assert.equal(name, 'security_monitor_finding_update');
        updates.push(args);
        item.status = args.action === 'reopen' ? 'open' : args.action;
        return { finding: item };
    } });
    const filters = env.root.byRole('findings-filters');
    await select(env);
    await env.detail.byText('button', 'Mark as false positive').click();
    assert.equal(env.statuses.at(-1), 'Finding marked as a false positive.');
    assert.deepEqual(env.rows.children.map((row) => row.dataset.findingId), ['f-2']);
    await filters.byText('button', 'False positives').click();
    await flush();
    assert.equal(filters.byText('button', 'False positives').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(env.rows.children.map((row) => row.dataset.findingId), ['f-1']);
    await env.rows.children[0].click();
    assert.ok(env.detail.byText('dd', 'False positive'));
    assert.equal(env.detail.byText('button', 'Mark as false positive'), null);
    await env.detail.byText('button', 'Reopen').click();
    assert.equal(env.statuses.at(-1), 'Finding reopened.');
    assert.equal(env.root.byRole('findings-empty').textContent, 'No false positives.');
    await filters.byText('button', 'Open').click();
    await flush();
    assert.equal(env.rows.children.length, 2);
    assert.deepEqual(updates, [{ id: 'f-1', action: 'false_positive' }, { id: 'f-1', action: 'reopen' }]);
});

test('a failed false positive update leaves the finding available for retry', async (t) => {
    const env = setup(t, { callMonitor: async (name) => {
        if (name === 'security_monitor_findings_list') return { findings: [finding()] };
        throw new Error('Permission denied');
    } });
    await select(env);
    await env.detail.byText('button', 'Mark as false positive').click();
    assert.match(env.statuses.at(-1), /not saved.*Permission denied/);
    assert.equal(env.view.selected().status, 'open');
    assert.equal(env.detail.byText('button', 'Mark as false positive').disabled, false);
});

test('one finding expands across all columns directly after its row and a second click collapses it', async (t) => {
    const env = setup(t, { findings: [finding({ id: 'a' }), finding({ id: 'b' }), finding({ id: 'c' })] });
    await env.view.load();
    const order = () => env.rows.children.map((row) => row.dataset.findingId || 'detail');
    const [first, second, third] = order();
    await env.rows.children[1].click();
    assert.deepEqual(order(), [first, second, 'detail', third]);
    const cell = env.rows.children[2].children[0];
    assert.equal(cell.getAttribute('colspan'), String(env.rows.children[1].children.length));
    assert.equal(cell.byRole('finding-detail'), env.detail);
    await env.rows.children[3].click();
    assert.deepEqual(order(), [first, second, third, 'detail']);
    assert.equal(env.rows.children[1].querySelector('button').getAttribute('aria-expanded'), 'false');
    assert.equal(env.rows.children[2].querySelector('button').getAttribute('aria-expanded'), 'true');
    await env.rows.children[2].click();
    assert.deepEqual(order(), [first, second, third]);
    assert.equal(env.detail.hidden, true);
});

test('closing a finding returns to the list and keeps the note draft without leaving a disable confirmation open', async (t) => {
    const env = setup(t);
    await env.view.load();
    assert.equal(env.detail.hidden, true);
    await env.rows.children[0].click();
    assert.equal(env.detail.hidden, false);
    assert.equal(env.rows.querySelector('button').getAttribute('aria-expanded'), 'true');
    const note = env.detail.querySelector('textarea');
    note.value = 'Review the scan';
    await note.fire('input');
    await env.detail.byRole('stop-button').click();
    assert.ok(env.detail.byRole('stop-confirm'));
    await env.detail.byText('button', 'Close').click();
    assert.equal(env.detail.hidden, true);
    assert.equal(env.rows.querySelector('button').getAttribute('aria-expanded'), 'false');
    await env.rows.children[0].click();
    assert.equal(env.detail.querySelector('textarea').value, 'Review the scan');
    assert.equal(env.detail.byRole('stop-confirm'), null);
    assert.ok(env.detail.byRole('stop-button'));
    assert.deepEqual(env.calls.map(([name]) => name), ['security_monitor_findings_list']);
});

test('a refresh keeps the expanded row with its finding after reordering and clears it when the finding leaves', async (t) => {
    const item = finding({ id: 'one', severity: 'high' });
    const other = finding({ id: 'two', severity: 'low' });
    const env = setup(t, { findings: [item, other] });
    await select(env, 'one');
    const detailRow = env.rows.children[1];
    assert.equal(detailRow.byRole('finding-detail'), env.detail);
    env.state.findings = [finding({ id: 'new', severity: 'high', lastAt: '2026-12-13T10:00:00Z' }), item, other];
    await env.view.load({ quiet: true });
    assert.equal(env.rows.children[1].dataset.findingId, 'one');
    assert.equal(env.rows.children[2], detailRow);
    env.state.findings = [other];
    await env.view.load({ quiet: true });
    assert.equal(env.rows.children.length, 1);
    assert.equal(env.detail.hidden, true);
    env.state.findings = [item, other];
    await env.view.load({ quiet: true });
    assert.equal(env.rows.children.length, 2);
    assert.equal(env.rows.querySelector('button').getAttribute('aria-expanded'), 'false');
});

test('a refresh that changes nothing leaves the detail, and a note being typed, alone', async (t) => {
    const env = setup(t);
    await select(env);
    const area = env.detail.find((element) => element.tagName === 'textarea');
    area.value = 'half a thought';
    await area.fire('input');
    await env.view.load({ quiet: true });
    assert.equal(env.detail.find((element) => element.tagName === 'textarea'), area, 'same element: not re-rendered');
    assert.equal(area.value, 'half a thought');
});

test('an unavailable list shows a retry message instead of stale emptiness', async (t) => {
    const env = setup(t, { callMonitor: async () => { throw new Error('boom'); } });
    await env.view.load();
    assert.match(env.root.byRole('findings-empty').textContent, /could not be loaded/);
});

test('an answer the page does not recognise shows a failed load, not "No open findings"', async (t) => {
    const env = setup(t, { callMonitor: async () => ({ ok: true, rows: [] }) });
    await env.view.load();
    assert.match(env.root.byRole('findings-empty').textContent, /could not be loaded/);
    assert.doesNotMatch(env.root.byRole('findings-empty').textContent, /No open findings/);
});

// The scanner's finding shape (lib/scanner/coordinator.mjs), shown as plain text with the rule's author and licence.
test('Scan results: state, file, rule set, matched rules with author and licence, and the evidence copy are shown as text', async (t) => {
    const scan = {
        state: 'matched', which: 'script', sha256: 'a'.repeat(64), rulesVersion: 'forge-core-2026.12', scannedAt: Date.parse('2026-12-11T10:00:00Z'), bytes: 2048,
        matches: [{ namespace: 'signature-base', rule: '<b>Evil_Script</b>', author: '<i>Florian</i>', license: 'DRL 1.1', set: 'core' }],
        evidence: { state: 'storage-full', bytes: 2048, note: 'copy <script>x</script> skipped' },
    };
    const env = setup(t, { findings: [finding({ scan })] });
    await select(env);
    const section = env.detail.find((element) => element.dataset.section === 'scan' || element.getAttribute?.('data-section') === 'scan');
    const text = (section || env.detail).textContent;
    for (const expected of ['Scanned: a rule matched', 'Script', 'a'.repeat(64), 'forge-core-2026.12', '2026-12-11 10:00:00 UTC', '2.0 KiB', 'signature-base / <b>Evil_Script</b>',
        'author <i>Florian</i>', 'licence DRL 1.1', 'No copy kept: the evidence storage is full', 'copy <script>x</script> skipped']) {
        assert.ok(text.includes(expected), expected);
    }
});

test('Health banner: the scanner that is unavailable on this image, or silent, is said so; ok and unknown say nothing', () => {
    const base = { knowsStream: true, stream: { connected: true, ageMs: 100 }, coverage: { degraded: false, gaps: [] }, storage: {}, deployment: { supported: true } };
    const ids = (scanner) => healthConditions({ ...base, scanner }, { now: 1, fetchedAt: 1 }).filter((condition) => condition.id === 'scanner');
    assert.match(ids({ state: 'unavailable', reason: 'no rules' })[0].text, /not available on this image/);
    assert.match(ids({ state: 'not-running' })[0].text, /stopped reporting/);
    assert.deepEqual([ids({ state: 'ok' }), ids({ state: 'unknown' }), ids(undefined)], [[], [], []]);
});

test('Health banner: a count of skipped AI opinion requests above zero is shown, zero is not', () => {
    const base = { knowsStream: true, stream: { connected: true, ageMs: 100 }, coverage: { degraded: false, gaps: [] }, storage: {}, deployment: { supported: true } };
    const shown = (dropped) => healthConditions({ ...base, ai: { dropped } }, { now: 1, fetchedAt: 1 }).filter((condition) => condition.id === 'ai-queue');
    assert.match(shown(3)[0].text, /3 AI opinion requests were skipped/);
    assert.match(shown(1)[0].text, /1 AI opinion request was skipped/);
    assert.deepEqual([shown(0), shown(undefined)], [[], []]);
});
