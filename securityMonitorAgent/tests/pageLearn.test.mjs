// The Findings tab's AI label, ordering, learn confirmation, and AI suggestions panel (DS005 Explorer page), on the fake DOM.
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFinding } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { compareFindings, hasLowAiOpinion, isAiSuggestion, isLikelyBenign } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { deferred, finding, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

const LOW = Object.freeze({ status: 'ok', risk: 'low', explanation: 'Routine cron housekeeping.', raised: false, previousSeverity: null, at: 1 });

// A Medium `new-program` finding the monitor would let an administrator learn, with a clean scan and no related High.
function learnable(id, overrides = {}) {
    return finding({
        id, rule: 'new-program', severity: 'medium', title: 'New program', ai: LOW,
        learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: false },
        program: {
            ...finding().program,
            name: `job-${id}`,
            cmd: { text: `/usr/bin/job-${id} --quiet`, rawLength: 24, args: 2, truncated: false },
            exe: { path: `/usr/bin/job-${id}`, fingerprint: { sha256: id.slice(-1).repeat(64) } },
        },
        ...overrides,
    });
}

function setup(t, findings, { refuse = new Set(), callMonitor } = {}) {
    const created = installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-suggestions': 'section', 'findings-rows': 'tbody', 'findings-empty': 'p', 'finding-detail': 'article', 'findings-pager': 'div' });
    const state = { findings };
    const calls = [];
    const statuses = [];
    const view = new SecurityMonitorFindings(root, {
        callMonitor: async (name, args) => {
            calls.push([name, args]);
            if (callMonitor) return callMonitor(name, args, state);
            if (name === 'security_monitor_findings_list') return { ok: true, findings: state.findings.filter((item) => item.status === args.status) };
            if (name === 'security_monitor_finding_update' && args.action === 'learn') {
                if (refuse.has(args.id)) throw Object.assign(new Error('The stored program no longer matches the finding.'), { code: 'not_learnable' });
                state.findings = state.findings.map((item) => (item.id === args.id ? { ...item, status: 'false_positive' } : item));
                return { finding: state.findings.find((item) => item.id === args.id) };
            }
            return {};
        },
        disable: async () => ({ status: 200, ok: true, data: { ok: true } }),
        setStatus: (message) => statuses.push(message),
        schedule: () => 0,
        unschedule: () => {},
    });
    view.initialize();
    t.after(() => view.deactivate());
    return { view, root, created, calls, statuses, state, panel: root.byRole('findings-suggestions'), rows: root.byRole('findings-rows'), detail: root.byRole('finding-detail') };
}

const learnCalls = (env) => env.calls.filter(([name, args]) => name === 'security_monitor_finding_update' && args.action === 'learn').map(([, args]) => args);
const checkboxes = (env) => env.panel.elements.filter((element) => element.tagName === 'input');

test('the contract reads `learn` fields and the model restricts benign labels and suggestions properly', () => {
    assert.deepEqual(normalizeFinding({ id: '1', learn: { eligible: true, suggestable: true, scanClean: true } }).learn, {
        eligible: true, reason: '', suggestable: true, scanClean: true, relatedHigh: false,
    });
    assert.deepEqual(normalizeFinding({ id: '1', learn: { eligible: true, relatedHigh: true } }).learn, {
        eligible: true, reason: '', suggestable: false, scanClean: false, relatedHigh: true,
    });
    assert.deepEqual(normalizeFinding({ id: '1', learn: { eligible: false, reason: 'rule-not-learnable' } }).learn, {
        eligible: false, reason: 'rule-not-learnable', suggestable: false, scanClean: false, relatedHigh: false,
    });
    assert.deepEqual(normalizeFinding({ id: '1' }).learn, {
        eligible: false, reason: '', suggestable: false, scanClean: false, relatedHigh: false,
    }, 'an answer without it offers nothing');

    const medium = normalizeFinding(learnable('f-1'));
    assert.deepEqual([hasLowAiOpinion(medium), isLikelyBenign(medium), isAiSuggestion(medium)], [true, true, true]);
    assert.equal(isLikelyBenign({ ...medium, rule: 'program-changed' }), false, 'replaced scripts/programs are never labelled benign');
    assert.equal(isAiSuggestion({ ...medium, rule: 'program-changed', learn: { ...medium.learn, suggestable: false } }), false);
    assert.equal(isLikelyBenign({ ...medium, rule: 'code-script-low' }), false);
    assert.equal(isLikelyBenign({ ...medium, severity: 'high' }), false, 'a High finding is never labelled');
    assert.equal(isLikelyBenign({ ...medium, learn: { ...medium.learn, relatedHigh: true } }), false, 'related High clears benign label');
    assert.equal(isAiSuggestion({ ...medium, status: 'acknowledged' }), false, 'only open findings are suggestions');
    assert.equal(isAiSuggestion({ ...medium, learn: { ...medium.learn, eligible: false } }), false);
    assert.equal(isAiSuggestion({ ...medium, learn: { ...medium.learn, scanClean: false } }), false, 'requires clean YARA scan');
    assert.equal(isAiSuggestion({ ...medium, learn: { ...medium.learn, relatedHigh: true } }), false);
    assert.equal(isLikelyBenign({ ...medium, ai: { ...LOW, risk: 'medium' } }), false);
    assert.equal(isLikelyBenign({ ...medium, ai: { status: 'unavailable', reason: 'timeout' } }), false);
});

test('only non-High, suggestable, non-relatedHigh low-risk findings sort after others of their severity', () => {
    const at = (hour) => `2026-12-11T${String(hour).padStart(2, '0')}:00:00Z`;
    const list = [
        normalizeFinding(learnable('benign-new', { lastAt: at(12) })),
        normalizeFinding(learnable('changed-not-demoted', { rule: 'program-changed', learn: { eligible: true, suggestable: false, scanClean: true, relatedHigh: false }, lastAt: at(11) })),
        normalizeFinding(learnable('related-high-not-demoted', { learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: true }, lastAt: at(10) })),
        normalizeFinding(finding({ id: 'plain-old', rule: 'new-program', severity: 'medium', lastAt: at(9) })),
        normalizeFinding(finding({ id: 'low', severity: 'low', lastAt: at(13) })),
        normalizeFinding(finding({ id: 'high', severity: 'high', ai: LOW, lastAt: at(8) })),
    ].sort(compareFindings);
    assert.deepEqual(list.map((item) => item.id), ['high', 'changed-not-demoted', 'related-high-not-demoted', 'plain-old', 'benign-new', 'low']);
});

test('the row and AI section show the label for never-seen programs; program-changed is never labelled or suggested', async (t) => {
    const changed = learnable('f-2', { rule: 'program-changed', learn: { eligible: true, suggestable: false, scanClean: true, relatedHigh: false } });
    const env = setup(t, [learnable('f-1'), changed, finding({ id: 'f-3', severity: 'high', ai: LOW })]);
    await env.view.load();
    const badges = env.rows.querySelectorAll('[data-role="ai-benign-badge"]');
    assert.equal(badges.length, 1, 'only the never-seen Medium finding is labelled');
    assert.equal(badges[0].textContent, 'Likely benign (AI)');
    env.view.open('f-2');
    assert.equal(env.detail.byRole('ai-benign'), null, 'program-changed has no benign badge');
    assert.equal(env.detail.byRole('ai-approve'), null, 'program-changed has no AI approval');
    env.view.open('f-1');
    assert.match(env.detail.byRole('ai-benign').textContent, /suggests adding it to the normal list/);
    assert.match(env.detail.textContent, /Routine cron housekeeping\./);
    assert.equal(env.view.selected().severity, 'medium');
    assert.equal(learnCalls(env).length, 0, 'showing a suggestion sends nothing');
});

test('an un-scanned finding is labelled benign when eligible but kept out of AI suggestions until scanClean is true', async (t) => {
    const env = setup(t, [learnable('f-1', { learn: { eligible: true, suggestable: true, scanClean: false, relatedHigh: false } })]);
    await env.view.load();
    assert.equal(env.panel.hidden, true);
    assert.equal(env.rows.querySelectorAll('[data-role="ai-benign-badge"]').length, 1);
    env.view.open('f-1');
    assert.match(env.detail.byRole('ai-benign').textContent, /clean YARA scan/);
    assert.equal(env.detail.byRole('ai-approve'), null);
});

test('the learn button appears only where the monitor allows it and sends `learn`', async (t) => {
    const env = setup(t, [learnable('f-1', { ai: null }), finding({ id: 'f-2', rule: 'R4', severity: 'medium', learn: { eligible: false, reason: 'rule-not-learnable' } })]);
    await env.view.load();
    env.view.open('f-2');
    assert.equal(env.detail.byRole('learn'), null, 'no button for a rule finding');
    env.view.open('f-1');
    const learn = env.detail.byRole('learn');
    assert.equal(learn.textContent, 'False positive: add to normal list');
    assert.equal(env.detail.byRole('ai-approve'), null, 'no AI approval without an AI answer');
    await learn.click();
    await flush();
    assert.deepEqual(learnCalls(env), [{ id: 'f-1', action: 'learn' }]);
    assert.ok(env.statuses.includes('Program added to the normal list; finding marked as a false positive.'));
});

test('the AI approval in the finding sends `learn`; a benign finding that is not open only shows the label', async (t) => {
    const env = setup(t, [learnable('f-1')]);
    await env.view.load();
    env.view.open('f-1');
    await env.detail.byRole('ai-approve').click();
    await flush();
    assert.deepEqual(learnCalls(env), [{ id: 'f-1', action: 'learn' }]);

    const acknowledged = setup(t, [learnable('f-3', { status: 'acknowledged' })]);
    acknowledged.view.select('acknowledged');
    await flush();
    acknowledged.view.open('f-3');
    assert.match(acknowledged.detail.byRole('ai-benign').textContent, /keeps its severity and status/);
    assert.equal(acknowledged.detail.byRole('ai-approve'), null);
});

test('the suggestions panel has no Select all, shows paths/hashes/command line, and approves only ticked items', async (t) => {
    const withScript = learnable('f-2', {
        program: {
            ...finding().program,
            name: 'node',
            cmd: { text: 'node /code/helper.js --check', rawLength: 40, args: 3, truncated: true },
            exe: { path: '/usr/bin/node', fingerprint: { sha256: '2'.repeat(64) } },
            script: { status: 'found', path: '/code/helper.js', location: 'code', fingerprint: { sha256: 'b'.repeat(64) } },
        },
    });
    const env = setup(t, [
        learnable('f-1'), withScript, learnable('f-3'),
        learnable('f-4', { learn: { eligible: false, reason: 'executable-not-fingerprinted' } }),
        finding({ id: 'f-5', severity: 'high', ai: LOW, learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: false } }),
    ]);
    await env.view.load();
    assert.equal(env.panel.hidden, false);
    assert.match(env.panel.textContent, /AI suggestions \(3\)/);
    assert.match(env.panel.textContent, /Routine cron housekeeping\./);
    assert.ok(env.panel.textContent.includes('/usr/bin/node'), 'shows executable path');
    assert.ok(env.panel.textContent.includes('2'.repeat(64)), 'shows executable fingerprint');
    assert.ok(env.panel.textContent.includes('/code/helper.js'), 'shows script path');
    assert.ok(env.panel.textContent.includes('b'.repeat(64)), 'shows script fingerprint');
    assert.ok(env.panel.textContent.includes('node /code/helper.js --check (truncated)'), 'shows command line and truncation');
    assert.equal(env.panel.elements.find((element) => element.tagName === 'button' && element.textContent === 'Select all'), undefined, 'no Select all button');
    assert.equal(env.panel.elements.find((element) => element.tagName === 'button' && element.textContent === 'Clear selection'), undefined, 'Clear selection hidden until ticked');
    assert.equal(checkboxes(env).length, 3);
    assert.ok(checkboxes(env).every((box) => box.checked === false), 'nothing starts ticked');
    const approve = () => env.panel.byRole('suggestions-approve');
    assert.equal(approve().disabled, true, 'nothing to approve yet');
    await approve().click();
    assert.equal(learnCalls(env).length, 0);

    await checkboxes(env)[0].fire('change', { target: { checked: true } });
    await checkboxes(env)[2].fire('change', { target: { checked: true } });
    assert.ok(env.panel.elements.find((element) => element.tagName === 'button' && element.textContent === 'Clear selection'));
    assert.equal(approve().textContent, 'Approve selected (2)');
    await approve().click();
    await flush();
    assert.deepEqual(learnCalls(env), [{ id: 'f-1', action: 'learn' }, { id: 'f-3', action: 'learn' }]);
    assert.ok(env.statuses.includes('2 programs added to the normal list.'));
    assert.match(env.panel.textContent, /AI suggestions \(1\)/, 'approved findings leave the Open list and the panel');
});

test('a refused approval is reported and leaves that finding open; other filters hide the panel', async (t) => {
    const env = setup(t, [learnable('f-1'), learnable('f-2')], { refuse: new Set(['f-2']) });
    await env.view.load();
    await checkboxes(env)[0].fire('change', { target: { checked: true } });
    await checkboxes(env)[1].fire('change', { target: { checked: true } });
    await env.panel.byRole('suggestions-approve').click();
    await flush();
    assert.deepEqual(learnCalls(env).map((args) => args.id), ['f-1', 'f-2']);
    assert.ok(env.statuses.some((message) => /^1 program added to the normal list\. 1 refused: The stored program no longer matches the finding\.$/.test(message)));
    assert.equal(env.state.findings.find((item) => item.id === 'f-2').status, 'open');
    assert.match(env.panel.textContent, /AI suggestions \(1\)/);
    env.view.select('acknowledged');
    await flush();
    assert.equal(env.panel.hidden, true);
});

test('hostile text in a suggestion stays text: no markup, no agent text in attributes, plain tags only', async (t) => {
    const hostile = '<img src=x onerror=alert(1)>';
    const env = setup(t, [learnable('f-1', {
        agent: `Repo/${hostile}`,
        ai: { ...LOW, explanation: '<script>alert(2)</script>' },
        program: {
            ...finding().program,
            name: hostile,
            cmd: { text: hostile, rawLength: 30, args: 1, truncated: false },
            exe: { path: `/tmp/${hostile}`, fingerprint: { sha256: 'f'.repeat(64) } },
            script: { status: 'found', path: `/code/${hostile}.sh`, fingerprint: { sha256: 'e'.repeat(64) } },
        },
    })]);
    await env.view.load();
    assert.ok(env.panel.textContent.includes(hostile));
    assert.ok(env.panel.textContent.includes('<script>alert(2)</script>'));
    assert.ok(env.panel.textContent.includes(`/code/${hostile}.sh`));
    const allowed = new Set(['tr', 'td', 'span', 'button', 'dl', 'dt', 'dd', 'section', 'h2', 'h3', 'h4', 'header', 'pre', 'p', 'ul', 'li', 'textarea', 'label', 'input']);
    for (const element of env.created) {
        assert.ok(allowed.has(element.tagName), `unexpected element <${element.tagName}>`);
        for (const [name, value] of element.attributes) assert.doesNotMatch(value, /[<>]/, `attribute ${name} of <${element.tagName}>`);
        for (const [name, value] of Object.entries(element.dataset)) assert.doesNotMatch(String(value), /[<>]/, `data-${name}`);
    }
});

test('relatedHigh clears benign label/suggestion and requires explicit confirmation with allowHigh on manual learn', async (t) => {
    const env = setup(t, [learnable('f-1', { learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: true } })]);
    await env.view.load();
    assert.equal(env.panel.hidden, true);
    assert.equal(env.rows.querySelectorAll('[data-role="ai-benign-badge"]').length, 0, 'related High hides row benign badge');
    env.view.open('f-1');
    assert.match(env.detail.byRole('ai-benign').textContent, /High finding exists/);
    assert.equal(env.detail.byRole('ai-approve'), null);
    assert.equal(env.detail.byRole('learn-high-warning'), null);

    await env.detail.byRole('learn').click();
    assert.equal(learnCalls(env).length, 0, 'first click asks for confirmation');
    assert.match(env.detail.byRole('learn-high-warning').textContent, /High finding exists/);

    await env.detail.byRole('learn-cancel').click();
    assert.equal(env.detail.byRole('learn-high-warning'), null);
    assert.equal(learnCalls(env).length, 0);

    await env.detail.byRole('learn').click();
    env.view.close();
    env.view.open('f-1');
    assert.equal(env.detail.byRole('learn-high-warning'), null, 'collapsing cancels pending confirmation');

    await env.detail.byRole('learn').click();
    await env.detail.byRole('learn-confirm').click();
    await flush();
    assert.deepEqual(learnCalls(env), [{ id: 'f-1', action: 'learn', allowHigh: true }]);
});

test('the High finding clears while the confirmation is open: the learn button works again, and a new High asks again', async (t) => {
    const env = setup(t, [learnable('f-1', { learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: true } })]);
    const relatedHigh = async (value) => {
        env.state.findings = [learnable('f-1', { learn: { eligible: true, suggestable: true, scanClean: true, relatedHigh: value } })];
        await env.view.load({ quiet: true });
    };
    await env.view.load();
    env.view.open('f-1');
    await env.detail.byRole('learn').click();
    assert.equal(env.detail.byRole('learn').disabled, true);
    await relatedHigh(false);
    assert.equal(env.detail.byRole('learn-high-warning'), null);
    assert.equal(env.detail.byRole('learn').disabled, false);
    await relatedHigh(true);
    assert.equal(env.detail.byRole('learn-high-warning'), null, 'the old press does not open the new confirmation');
    assert.equal(env.detail.byRole('learn').disabled, false);
    await relatedHigh(false);
    await env.detail.byRole('learn').click();
    await flush();
    assert.deepEqual(learnCalls(env), [{ id: 'f-1', action: 'learn' }]);
});

test('batch approval and detail learn buttons share busy guards so the same finding is not learned twice', async (t) => {
    let gate = deferred();
    const handler = async (name, args, state) => {
        if (name === 'security_monitor_findings_list') return { ok: true, findings: state.findings.filter((item) => item.status === args.status) };
        if (name === 'security_monitor_finding_update' && args.action === 'learn') {
            await gate.promise;
            state.findings = state.findings.map((item) => (item.id === args.id ? { ...item, status: 'false_positive' } : item));
            return { finding: state.findings.find((item) => item.id === args.id) };
        }
        return {};
    };
    const envA = setup(t, [learnable('f-1')], { callMonitor: handler });
    await envA.view.load();
    envA.view.open('f-1');
    await checkboxes(envA)[0].fire('change', { target: { checked: true } });
    const batch = envA.panel.byRole('suggestions-approve').click();
    assert.equal(envA.detail.byRole('learn').disabled, true, 'detail learn button is disabled during batch approval');
    assert.equal(envA.detail.byRole('ai-approve').disabled, true, 'detail ai-approve button is disabled during batch approval');
    await envA.detail.byRole('learn').click();
    await envA.detail.byRole('ai-approve').click();
    assert.equal(learnCalls(envA).length, 1);
    gate.resolve();
    await batch;
    await flush();
    assert.equal(learnCalls(envA).length, 1);

    gate = deferred();
    const envB = setup(t, [learnable('f-1')], { callMonitor: handler });
    await envB.view.load();
    envB.view.open('f-1');
    await checkboxes(envB)[0].fire('change', { target: { checked: true } });
    const single = envB.detail.byRole('learn').click();
    assert.equal(envB.panel.byRole('suggestions-approve').disabled, true, 'Approve selected is disabled when checked item is busy');
    await envB.panel.byRole('suggestions-approve').click();
    assert.equal(learnCalls(envB).length, 1);
    gate.resolve();
    await single;
    await flush();
    assert.equal(learnCalls(envB).length, 1);
});
