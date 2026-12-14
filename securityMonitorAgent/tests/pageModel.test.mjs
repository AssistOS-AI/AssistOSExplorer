import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { scopeCssToComponent } from '../../explorer/utils/pluginUtils.core.js';
import { normalizeAgents, normalizeFinding, normalizeFindings, normalizePrograms, normalizeStatus } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import {
    STREAM_STALE_AFTER_MS, describeFacts, displaySafe, errorCodeOf, healthConditions, isAdminProjection, parseFingerprints,
    parsePositiveInteger, stopEligibility, stopState,
} from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { finding } from './pageFakeDom.mjs';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'IDE-plugins', 'security-monitor');

function walk(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(directory, entry.name)) : [path.join(directory, entry.name)]));
}

const eligibility = (overrides) => stopEligibility(normalizeFinding(finding(overrides)));
const withOwner = (owner, extra = {}) => ({ owner: { ...finding().owner, ...owner }, ...extra });

test('a current finding about an ordinary agent gets a stop button with the exact Marketplace request', () => {
    const result = eligibility({});
    assert.equal(result.allowed, true);
    assert.deepEqual(result.body, {
        action: 'disable_agent',
        agentRef: 'AchillesIDE/roboWorkAgent',
        instance: 'ploinky_AchillesIDE_roboWorkAgent_ws_ab12',
        expectedInstanceId: 'inst-1',
        expectedEnableGeneration: 'gen-1',
    });
});

test('no stop button for Explorer, UserPersisto, the monitor itself, whatever the repository is called', () => {
    for (const [ref, words] of [
        ['AchillesIDE/explorer', /Explorer/], ['AchillesIDE/userPersistoAgent', /sign-in/], ['AchillesIDE/securityMonitorAgent', /Security Monitor/],
        ['AssistOSExplorer/explorer', /Explorer/], ['Other/securityMonitorAgent', /Security Monitor/], ['Other/EXPLORER', /Explorer/],
    ]) {
        const result = eligibility(withOwner({ agent: ref }, { agent: ref }));
        assert.equal(result.allowed, false, ref);
        assert.match(result.reason, words, ref);
    }
});

test('no stop button for Ploinky\'s own programs, unknown owners, pending owners or canary containers, each with its reason', () => {
    assert.match(eligibility({ agent: 'ploinky', owner: { kind: 'ploinky' } }).reason, /Ploinky itself/);
    assert.match(eligibility({ agent: 'unknown', owner: { kind: 'unknown' } }).reason, /could not tell which agent/);
    assert.match(eligibility({ owner: { ...finding().owner, kind: 'pending' } }).reason, /could not tell which agent/);
    const canary = eligibility(withOwner({ canary: true }));
    assert.equal(canary.allowed, false);
    assert.match(canary.reason, /canary/);
});

test('the stop button fails closed when the instance identity is missing, blank, malformed or not a string', () => {
    for (const owner of [{ container: '' }, { instance: '' }, { enableGeneration: '' }, { instance: '   ' }, { enableGeneration: 7 }, { instance: 12 }, { container: null }]) {
        const result = eligibility(withOwner(owner));
        assert.equal(result.allowed, false, JSON.stringify(owner));
        assert.match(result.reason, /does not name the agent instance/);
    }
    for (const agent of ['', 'noslash', 'a/b/c', 'agent:AchillesIDE/foo', '../etc/passwd', 'a b/c']) {
        assert.equal(eligibility(withOwner({ agent }, { agent })).allowed, false, agent);
    }
});

test('identity values are sent exactly as published: no trimming, no type conversion', () => {
    const result = eligibility(withOwner({ instance: ' inst-1 ', enableGeneration: '007' }));
    assert.equal(result.body.expectedInstanceId, ' inst-1 ');
    assert.equal(result.body.expectedEnableGeneration, '007');
});

test('stopState derives "outcome unknown" from the finding itself', () => {
    assert.deepEqual(stopState({ stop: null }), { state: 'none' });
    assert.deepEqual(stopState({ stop: { requestedAt: 'x', outcome: '' } }), { state: 'unknown' });
    assert.deepEqual(stopState({ stop: { requestedAt: 'x', outcome: 'disabled' } }), { state: 'disabled', outcome: 'disabled' });
    assert.deepEqual(stopState({ stop: { requestedAt: 'x', outcome: 'stale_target' } }), { state: 'recorded', outcome: 'stale_target' });
});

test('the refusal code is read from `error`, then `code`, then `error.code`', () => {
    assert.equal(errorCodeOf({ ok: false, error: 'stale_target', message: 'm' }), 'stale_target');
    assert.equal(errorCodeOf({ ok: false, error: 'agent_instance_not_found' }), 'agent_instance_not_found');
    assert.equal(errorCodeOf({ code: 'stale_target' }), 'stale_target');
    assert.equal(errorCodeOf({ error: { code: 'stale_target' } }), 'stale_target');
    assert.equal(errorCodeOf({ error: 'a', code: 'b' }), 'a');
    assert.equal(errorCodeOf(null), '');
    assert.equal(errorCodeOf({}), '');
});

// Health banner: a pure function of (status, now, fetchedAt).
const status = (overrides = {}) => normalizeStatus({ status: { stream: { connected: true, ageMs: 1_000 }, storage: {}, deployment: { supported: true }, ...overrides } });
const ids = (conditions) => conditions.map((condition) => condition.id);

test('health banner: a healthy monitor shows nothing', () => {
    assert.deepEqual(healthConditions(status(), { now: 1_000, fetchedAt: 1_000 }), []);
});

test('a coverage gap within one displayed second shows the time once and keeps the reason', () => {
    const coverage = { gaps: [{ from: 1_000, to: 1_250, reason: 'degraded' }] };
    const [gap] = healthConditions(status({ coverage }), { now: 2_000, fetchedAt: 2_000 });
    assert.equal(gap.id, 'coverage');
    assert.deepEqual(gap.text.match(/1970-01-01 00:00:01 UTC/g), ['1970-01-01 00:00:01 UTC']);
    assert.match(gap.text, /degraded/);
});

test('health banner: the stream is stale only when older than 15 seconds, and keeps ageing between polls', () => {
    const at = (age, elapsed = 0) => ids(healthConditions(status({ stream: { connected: true, ageMs: age } }), { now: 10_000 + elapsed, fetchedAt: 10_000 }));
    assert.equal(STREAM_STALE_AFTER_MS, 15_000);
    assert.deepEqual(at(15_000), [], 'exactly 15 seconds is not older than 15 seconds');
    assert.deepEqual(at(15_001), ['stream']);
    assert.deepEqual(at(14_000), []);
    assert.deepEqual(at(14_000, 2_000), ['stream'], 'the age keeps counting after the answer');
    const byTime = healthConditions(status({ stream: { connected: true, lastRecordAt: 100_000, now: 120_000 } }), { now: 500, fetchedAt: 500 });
    assert.deepEqual(ids(byTime), ['stream'], 'age from the last record and the server clock');
    assert.match(byTime[0].text, /20 seconds/);
});

test('health banner: a disconnected stream, a coverage gap, storage and an unsupported deployment each have a condition', () => {
    const options = { now: 1_000, fetchedAt: 1_000 };
    assert.deepEqual(ids(healthConditions(status({ stream: { connected: false } }), options)), ['stream']);
    const gap = healthConditions(status({ coverage: { gaps: [{ from: 1_000, to: 5_000, reason: 'router-restarted' }] } }), options);
    assert.deepEqual(ids(gap), ['coverage']);
    assert.match(gap[0].text, /router-restarted/);
    assert.deepEqual(ids(healthConditions(status({ coverage: { degraded: true } }), options)), ['coverage']);
    assert.deepEqual(ids(healthConditions(status({ storage: { nearlyFull: true } }), options)), ['storage']);
    assert.deepEqual(ids(healthConditions(status({ storage: { usedBytes: 95, limitBytes: 100 } }), options)), ['storage']);
    assert.deepEqual(ids(healthConditions(status({ storage: { usedBytes: 50, limitBytes: 100 } }), options)), []);
    const unsupported = healthConditions(status({ deployment: { supported: false, reason: 'host sandbox' } }), options);
    assert.deepEqual(ids(unsupported), ['deployment']);
    assert.match(unsupported[0].text, /Not available on this deployment type: host sandbox/);
});

// Removed with the e-mail wiring (owner decision 2026-12-11): 'health banner: email conditions say why, including an
// exhausted allowance and a busy CSV Mail' asserted the page's e-mail conditions, which no longer exist; the page ignoring a
// status that still carries an e-mail state is asserted in uiOnly.test.mjs.

test('health banner: a failed status call is itself a condition and keeps the older answer visible as stale', () => {
    const result = healthConditions(status(), { now: 1_000, fetchedAt: 1_000, fetchError: 'HTTP 503' });
    assert.deepEqual(ids(result), ['unreachable']);
    assert.deepEqual(ids(healthConditions(null, { now: 1, fetchedAt: 0, fetchError: 'no answer' })), ['unreachable']);
    assert.deepEqual(healthConditions(null, { now: 1, fetchedAt: 0 }), []);
});

test('displaySafe shows control and direction-changing characters as code points and bounds the length', () => {
    assert.equal(displaySafe('a‮b'), 'a<U+202E>b');
    assert.equal(displaySafe('x\u0007y'), 'x<U+0007>y');
    assert.equal(displaySafe('line1\nline2\ttab'), 'line1\nline2\ttab');
    assert.equal(displaySafe(null), '');
    assert.equal(displaySafe({ a: 1 }), '');
    assert.match(displaySafe('z'.repeat(20), 5), /^zzzzz …$/);
});

test('describeFacts flattens to plain text pairs and never keeps markup as structure', () => {
    const facts = describeFacts({ state: 'match', matches: [{ rule: '<script>alert(1)</script>' }], list: ['a', 'b'], deep: { a: { b: { c: 'too deep' } } } });
    assert.deepEqual(facts.find(([label]) => label === 'state'), ['state', 'match']);
    assert.deepEqual(facts.find(([label]) => label === 'matches[1].rule'), ['matches[1].rule', '<script>alert(1)</script>']);
    assert.deepEqual(facts.find(([label]) => label === 'list'), ['list', 'a, b']);
    assert.equal(facts.some(([label]) => label.startsWith('deep.a.b')), false);
});

test('settings validators', () => {
    // parseRecipients (addresses, at most 10) was removed with the e-mail settings (owner decision 2026-12-11).
    assert.deepEqual(parseFingerprints(`${'A'.repeat(64)}\n`), { ok: true, value: ['a'.repeat(64)] });
    assert.equal(parseFingerprints('abc').ok, false);
    assert.equal(parsePositiveInteger('24', 'Window').value, 24);
    for (const bad of ['', '0', '-1', '1.5', 'x']) assert.equal(parsePositiveInteger(bad, 'Window').ok, false, bad);
});

test('the menu entry follows Explorer\'s meaning of an administrator, minus the guest role (access itself is decided by the Router and the agent)', () => {
    assert.equal(isAdminProjection({ roles: ['admin'] }), true);
    assert.equal(isAdminProjection({ roles: ['Admin', 'user'] }), true);
    assert.equal(isAdminProjection({ username: 'admin', roles: [] }), true);
    assert.equal(isAdminProjection({ id: 'local:admin' }), true);
    assert.equal(isAdminProjection({ roles: ['admin', 'guest'] }), false);
    assert.equal(isAdminProjection({ roles: ['user'] }), false);
    assert.equal(isAdminProjection({ username: 'alice' }), false);
    assert.equal(isAdminProjection(null), false);
});

test('without owner.agent there is no stop button, even when the finding names an agent', () => {
    const result = stopEligibility(normalizeFinding(finding({ owner: { ...finding().owner, agent: '' } })));
    assert.equal(result.allowed, false);
});

test('an answer the page does not recognise is a failed load, never an empty list', () => {
    assert.throws(() => normalizeFindings({ ok: true }), /does not recognise/);
    assert.throws(() => normalizeFindings({ ok: true, rows: [] }), /does not recognise/);
    assert.throws(() => normalizeAgents({ ok: true, agents: 'x' }), /does not recognise/);
    assert.throws(() => normalizePrograms({}), /does not recognise/);
    assert.deepEqual(normalizeFindings({ ok: true, findings: [] }), []);
    assert.deepEqual(normalizeAgents({ ok: true, items: [] }), []);
});

test('a status answer with nothing about the stream is itself a banner condition', () => {
    const unknown = normalizeStatus({ ok: true, status: { storage: {} } });
    assert.equal(unknown.knowsStream, false);
    assert.deepEqual(ids(healthConditions(unknown, { now: 1, fetchedAt: 1 })), ['status']);
    assert.equal(normalizeStatus({ stream: { connected: true } }).knowsStream, true);
    assert.equal(normalizeStatus({ stream: { lastRecordAt: 5 } }).knowsStream, true);
});

test('agents from the monitor\'s store: off since/by, last seen and the learning window are read from the stored names', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const agents = normalizeAgents({ agents: [
        { agent: 'a/b', monitoring: false, monitoringChangedAt: 1_000, monitoringChangedBy: 'alice', learningUntil: now + 1_000, lastSeen: 5, scanPrivateHome: true, r6Enabled: false },
        { agent: 'a/c', monitoring: true, learningUntil: now - 1_000 },
    ] }, now);
    assert.deepEqual([agents[0].monitoringEnabled, agents[0].offSince, agents[0].offBy, agents[0].learning.state, agents[0].lastSeenAt, agents[0].scanPrivateHome, agents[0].r6Disabled], [false, 1_000, 'alice', 'learning', 5, true, true]);
    assert.equal(agents[1].learning.state, 'learned');
});

test('the plugin is an administrator-only account-menu entry with the page as its dependency', () => {
    const config = JSON.parse(fs.readFileSync(path.join(pluginDir, 'config.json'), 'utf8'));
    assert.equal(config.pluginCategory, 'application');
    assert.equal(config.id, 'security-monitor');
    assert.equal(config.adminOnly, true);
    assert.deepEqual(config.location, ['file-exp:account-menu']);
    assert.equal(config.type, 'embedded');
    assert.deepEqual(config.dependencies, [{ component: 'security-monitor-page', presenter: 'SecurityMonitorPage', type: 'embedded' }]);
    assert.ok(fs.existsSync(path.join(pluginDir, 'icon.svg')));
    const html = fs.readFileSync(path.join(pluginDir, 'security-monitor-button.html'), 'utf8');
    assert.match(html, /data-local-action="openPage"/);
});

test('no plugin source can write markup, run code from text or navigate to agent text', () => {
    const sources = walk(pluginDir).filter((file) => /\.(js|html)$/.test(file));
    assert.ok(sources.length >= 10);
    for (const file of sources) {
        const source = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|\beval\s*\(|new Function/, path.basename(file));
    }
    for (const file of sources.filter((name) => name.endsWith('.html'))) {
        const source = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(source, /\{\{|\$\{|<script|\son[a-z]+=/i, `${path.basename(file)} is a static template`);
    }
});

test('Explorer scopes the tab row and health banner to a single monitor host', () => {
    const css = fs.readFileSync(path.join(pluginDir, 'components', 'security-monitor-page', 'security-monitor-page.css'), 'utf8');
    // Explorer prefixes selectors before the browser discards CSS comments.
    const scoped = scopeCssToComponent(css, 'security-monitor-page').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(scoped, /security-monitor-page\s+security-monitor-page\b/);
    assert.match(scoped, /security-monitor-page \.security-monitor-tabs\s*\{[^}]*display:\s*flex/);
    assert.match(scoped, /security-monitor-page \.sm-health-banner\s*\{/);
});

test('the template has no data-local-action that carries agent text, and no textarea can resize', () => {
    const htmlFile = path.join(pluginDir, 'components', 'security-monitor-page', 'security-monitor-page.html');
    const actions = [...fs.readFileSync(htmlFile, 'utf8').matchAll(/data-local-action="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(actions.every((action) => /^(selectTab (findings|agents|programs|settings)|reload)$/.test(action)), actions.join(', '));
    const css = fs.readFileSync(path.join(pluginDir, 'components', 'security-monitor-page', 'security-monitor-page.css'), 'utf8');
    assert.match(css, /textarea\s*\{[^}]*resize:\s*none/);
});
