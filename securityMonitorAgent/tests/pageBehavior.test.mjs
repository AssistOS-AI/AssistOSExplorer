import assert from 'node:assert/strict';
import test from 'node:test';
import { SecurityMonitorAgents } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-agents.js';
import { SecurityMonitorFindings } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-findings.js';
import { normalizeFinding, normalizeStatus } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { healthConditions, stopEligibility } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { deferred, flush, installDocument, makeRoot } from './pageFakeDom.mjs';

const agent = { agent: 'repo/worker', monitoringEnabled: true };
const profile = { revision: 3, mode: 'shadow', features: ['cpu'], release: { alerts: false }, coverage: { reason: '<bad>' }, candidate: { state: 'collecting', metrics: { cpu: { count: 10, ready: false } } }, episodes: { recent: [] } };

test('profile uses plain text, confirms actions and sends the displayed revision', async t => {
    installDocument(t);
    const calls = [];
    let changed = 0;
    const view = new SecurityMonitorAgents(makeRoot({}), { onChanged: () => { changed++; }, callMonitor: async (name, args) => { calls.push([name, args]); return { profile }; } });
    const details = view.behaviorControl(agent);
    details.open = true;
    await details.fire('toggle'); await flush();
    assert.match(details.textContent, /<bad>/);
    assert.match(details.textContent, /10 usable minutes/);
    assert.match(details.textContent, /unavailable until the pilot/);
    assert.equal(details.byText('button', 'Activate alerts'), null);
    await details.byText('button', 'Discard candidate').click();
    assert.equal(calls.length, 1);
    await details.byText('button', 'Confirm').click(); await flush();
    assert.deepEqual(calls[1][1], { agent: 'repo/worker', action: 'discard', expectedRevision: 3 });
    assert.equal(changed, 1);
});

test('closed and redrawn profile ignores an old read', async t => {
    installDocument(t);
    const pending = deferred();
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: () => pending.promise });
    const details = view.behaviorControl(agent);
    details.open = true; await details.fire('toggle');
    details.open = false; await details.fire('toggle');
    const closed = details.textContent;
    pending.resolve({ profile }); await flush();
    assert.equal(details.textContent, closed);
    assert.equal(details.querySelector('table'), null);
});

test('episode links open exact finding IDs and report concurrent eligible count', async t => {
    installDocument(t);
    const ids = [];
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async () => ({}), openFinding: id => ids.push(id) });
    const content = document.createElement('div');
    view.renderEpisode(content, { findingId: 'own', relatedFindingIds: ['related'], concurrent: [{ metric: 'cpu', minute: 0, eligible: 6, members: [{ agent: 'repo/other', findingId: 'other' }] }] });
    assert.match(content.textContent, /6 agents had usable data/);
    await content.byText('button', 'repo/other finding').click();
    assert.deepEqual(ids, ['other']);
});

test('aggregate finding refuses stop and health warning is visible', () => {
    const finding = normalizeFinding({ id: 'one', rule: 'behavior-anomaly', owner: { kind: 'agent', agent: 'repo/worker', container: 'c', instance: 'i', enableGeneration: 'g' }, facts: { episodeId: 'e' } });
    assert.equal(stopEligibility(finding).allowed, false);
    assert.equal(finding.facts.episodeId, 'e');
    const status = normalizeStatus({ behavior: { warning: 'limited' } });
    assert.ok(healthConditions(status).some(item => item.id === 'behavior' && item.text.includes('limited')));
});

test('finding links use the finding tool even when outside the current list', async t => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-pager': 'div', 'findings-empty': 'p', 'finding-detail': 'div' });
    const calls = [];
    const view = new SecurityMonitorFindings(root, { callMonitor: async (name, args) => { calls.push([name, args]); return { finding: { id: args.id, status: 'dismissed', rule: 'behavior-anomaly', facts: { episodeId: 'e' } } }; }, disable: async () => {} });
    view.initialize();
    await view.openById('outside');
    assert.deepEqual(calls[0], ['security_monitor_finding_get', { id: 'outside' }]);
    assert.equal(view.selectedId, 'outside');
    assert.equal(view.filter, 'dismissed');
});

test('activation selects features and confirms exact candidate digest', async t => {
    installDocument(t);
    const calls = [];
    const enabled = { ...profile, release: { alerts: true, ai: false }, candidate: { state: 'sealed', digest: 'candidate', readyFeatures: ['cpu', 'rss'] } };
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async (name, args) => { calls.push([name, args]); return { profile: enabled }; } });
    const details = view.behaviorControl(agent);
    details.open = true; await details.fire('toggle'); await flush();
    const rss = details.querySelectorAll('input')[3];
    rss.checked = true; await rss.fire('change');
    await details.byText('button', 'Activate alerts').click();
    assert.equal(calls.length, 1);
    await details.byText('button', 'Confirm').click(); await flush();
    assert.deepEqual(calls[1][1], { agent: 'repo/worker', action: 'activate', expectedRevision: 3, digest: 'candidate', features: ['cpu', 'rss'] });
});

test('late finding lookup cannot replace a newer lookup', async t => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-pager': 'div', 'findings-empty': 'p', 'finding-detail': 'div' });
    const pending = deferred();
    const view = new SecurityMonitorFindings(root, { callMonitor: async (_name, args) => args.id === 'old' ? pending.promise : { finding: { id: args.id, status: 'open' } }, disable: async () => {} });
    view.initialize();
    const old = view.openById('old');
    await view.openById('new');
    pending.resolve({ finding: { id: 'old', status: 'open' } }); await old;
    assert.equal(view.selectedId, 'new');
});

test('linked selection preserves full page cursor and refreshes or removes changed findings', async t => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-pager': 'div', 'findings-empty': 'p', 'finding-detail': 'div' });
    const page = Array.from({ length: 500 }, (_, i) => ({ id: `id${String(i).padStart(3, '0')}`, status: 'open', severity: 'medium' }));
    let linked = { id: 'outside', status: 'open', notes: [] };
    const view = new SecurityMonitorFindings(root, { callMonitor: async name => name.endsWith('findings_list') ? { findings: page } : { finding: linked }, disable: async () => {} });
    view.initialize();
    await view.openById('outside');
    assert.equal(view.findings.length, 500);
    assert.equal(root.byRole('findings-pager').byText('button', 'Next').disabled, false);
    linked = { ...linked, notes: [{ text: 'updated' }], stop: { outcome: 'disabled' } };
    await view.load({ quiet: true });
    assert.equal(view.selected().notes[0].text, 'updated');
    assert.equal(view.selected().stop.outcome, 'disabled');
    linked = { ...linked, status: 'dismissed' };
    await view.load({ quiet: true });
    assert.equal(view.selectedId, null);
});

test('ordinary navigation and deactivation invalidate pending linked lookups', async t => {
    installDocument(t);
    const root = makeRoot({ 'findings-filters': 'div', 'findings-rows': 'tbody', 'findings-pager': 'div', 'findings-empty': 'p', 'finding-detail': 'div' });
    for (const navigate of [view => view.open('ordinary'), view => view.resetPage([]), view => view.deactivate()]) {
        const pending = deferred();
        const messages = [];
        const view = new SecurityMonitorFindings(root, { callMonitor: () => pending.promise, disable: async () => {}, setStatus: message => messages.push(message) });
        view.initialize();
        view.findings = [normalizeFinding({ id: 'ordinary', status: 'open' })];
        const request = view.openById('late');
        navigate(view);
        pending.reject(new Error('late')); await request;
        assert.notEqual(view.selectedId, 'late');
        assert.equal(messages.includes('The finding could not be loaded.'), false);
    }
});

test('episode warns when historical evidence needs review and concurrency is truncated', t => {
    installDocument(t);
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async () => ({}) });
    const content = document.createElement('div');
    view.renderEpisode(content, { reviewRequired: true, concurrentTruncated: true });
    assert.match(content.textContent, /Historical evidence requires review/);
    assert.match(content.textContent, /Only the first 32 matching entries/);
});

test('retained and candidate profiles offer separate activation choices', async t => {
    installDocument(t);
    const calls = [];
    const enabled = { ...profile, release: { alerts: true }, active: { state: 'sealed', digest: 'retained', readyFeatures: ['cpu'] }, candidate: { state: 'sealed', digest: 'new', readyFeatures: ['cpu'] } };
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async (name, args) => { calls.push([name, args]); return { profile: enabled }; } });
    const details = view.behaviorControl(agent);
    details.open = true; await details.fire('toggle'); await flush();
    assert.ok(details.byText('button', 'Activate alerts'));
    await details.byText('button', 'Reactivate retained profile').click();
    await details.byText('button', 'Confirm').click(); await flush();
    assert.equal(calls[1][1].digest, 'retained');
    assert.deepEqual(calls[1][1].features, ['cpu']);
});

test('activation is disabled without a ready numerical feature and profile shows assurance', async t => {
    installDocument(t);
    const enabled = { ...profile, features: [], exceptions: ['resource-cpu'], release: { alerts: true }, candidate: { state: 'sealed', digest: 'candidate', readyFeatures: ['cpu'], assurance: { contributors: 3, unscanned: 1, unresolved: 2 } } };
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async () => ({ profile: enabled }) });
    const details = view.behaviorControl(agent);
    details.open = true; await details.fire('toggle'); await flush();
    assert.equal(details.byText('button', 'Activate alerts'), null);
    assert.match(details.textContent, /1 unscanned · 2 unresolved/);
    assert.match(details.textContent, /Missing file proof prevents alert activation/);
    assert.match(details.textContent, /resource cpu/);
    enabled.candidate.assurance.unresolved = 0;
    details.open = false; await details.fire('toggle');
    details.open = true; await details.fire('toggle'); await flush();
    assert.equal(details.byText('button', 'Activate alerts').disabled, true);
    const cpu = details.querySelectorAll('input')[2];
    cpu.checked = true; await cpu.fire('change');
    assert.equal(details.byText('button', 'Activate alerts').disabled, false);
});

test('reactivation requires fresh opt-in for automatic behavior opinions', async t => {
    installDocument(t);
    const calls = [];
    const features = ['cpu', 'relationships'];
    const retained = { ...profile, release: { alerts: true, ai: true }, features, autoOpinion: true,
        active: { state: 'sealed', digest: 'kept', readyFeatures: features }, candidate: null };
    const view = new SecurityMonitorAgents(makeRoot({}), {
        callMonitor: async (name, args) => { calls.push([name, args]); return { profile: retained }; },
    });
    const details = view.behaviorControl(agent);
    details.open = true;
    await details.fire('toggle');
    await flush();
    await details.byText('button', 'Reactivate retained profile').click();
    const [option] = details.querySelectorAll('input');
    assert.equal(option.checked, false);
    option.checked = true;
    await details.byText('button', 'Confirm').click();
    await flush();
    assert.equal(calls[1][1].autoOpinion, true);
    assert.deepEqual(calls[1][1].features, features);
});

test('an incomplete primary identity explains why an administrator cannot start observation', async t => {
    installDocument(t);
    const unavailable = { ...profile, mode: 'off', candidate: null, readyToStart: false, coverage: { reason: 'incomplete-identity' } };
    const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async () => ({ profile: unavailable }) });
    const details = view.behaviorControl(agent);
    details.open = true; await details.fire('toggle'); await flush();
    assert.equal(details.byText('button', 'Start observation'), null);
    assert.match(details.textContent, /primary instance/i);
});

test('unavailable observation explains pending acknowledgement and shared storage pressure', async t => {
    installDocument(t);
    for (const [reason, explanation] of [['policy-not-acknowledged', /confirm the monitoring policy/], ['storage-limit', /storage pressure/]]) {
        const unavailable = { ...profile, mode: 'off', candidate: null, readyToStart: false, coverage: { reason } };
        const view = new SecurityMonitorAgents(makeRoot({}), { callMonitor: async () => ({ profile: unavailable }) });
        const details = view.behaviorControl(agent);
        details.open = true; await details.fire('toggle'); await flush();
        assert.equal(details.byText('button', 'Start observation'), null);
        assert.match(details.textContent, explanation);
    }
});
