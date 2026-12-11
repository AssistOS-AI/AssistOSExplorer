// The two additive Router fields: the by-path location of a script that exited before it was read, and the
// `file coverage blocked: ` gaps (status `fileCoverage` and the `file-coverage-blocked` banner).
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import * as baseline from '../lib/baseline.mjs';
import { decide } from '../lib/baseline.mjs';
import { actorForIpc } from '../lib/admin.mjs';
import { startCore } from '../server/core.mjs';
import * as rules from '../lib/rules.mjs';
import { SecurityMonitorHealth } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-health.js';
import { healthConditions } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-model.js';
import { normalizeStatus } from '../IDE-plugins/security-monitor/components/security-monitor-page/security-monitor-contract.js';
import { createClock, grant, sharedInvocationAuth, tempDir } from './helpers.mjs';
import { installDocument, makeRoot } from './pageFakeDom.mjs';
import { asItems, createStream, program } from './streamRecords.mjs';

const { authInfoFromInvocation } = await import(pathToFileURL(sharedInvocationAuth).href);
const admin = actorForIpc(authInfoFromInvocation(grant({ tool: 'security_monitor_status_get', sub: 'user:sso:42', actor: { kind: 'user', id: 'user:sso:42', roles: ['admin'] }, usr: { id: 'sso:42', username: 'ana', roles: ['admin'] } })));
const AGENT = 'AchillesIDE/explorer';
const E = 'e'.repeat(64);
const PREFIX = 'file coverage blocked: ';

// ----- decide(): the script location of a script that exited before it was read -----

const known = { exact: () => false, byExe: () => true, byName: () => [] };
const exited = (script) => ({
    pid: 1, name: 'node', origin: 'tree', nested: false, owner: { kind: 'agent', agent: 'repo/agent', codeWritableByAgents: false },
    exe: { path: '/usr/local/bin/node', fingerprint: { sha256: 'e1' } }, script: { status: 'exited-before-read', path: '/code/t.js', ...script },
});
const base = { now: 1_000_000, learningUntil: null, mode: 'strict', ownerKind: 'agent', nested: false, origin: 'tree', known, codeWritableByAgents: false };

test('exited-before-read: a script on the code mount flagged by path is the code-mount exception (strict, code not writable)', () => {
    const prog = exited({ location: 'code', locationByPath: true });
    assert.equal(decide(prog, { ...base, scriptStatus: 'exited-before-read', scriptLocation: 'code', scriptLocationByPath: true }).action, 'record');
    // Without a state override the program's own fields decide.
    assert.equal(decide(prog, { ...base }).action, 'record');
    assert.equal(decide(prog, { ...base, codeWritableByAgents: true }).entry.kind, 'code-script-low');
});

test('exited-before-read: an unflagged location is never the code mount, an unflagged other stays a new program', () => {
    assert.equal(decide(exited({ location: 'other' }), { ...base }).entry.kind, 'new-program');
    assert.equal(decide(exited({ location: 'code' }), { ...base }).entry.kind, 'new-program', 'a code location without the by-path flag is not trusted');
    assert.equal(decide(exited({ location: 'code', locationByPath: false }), { ...base }).entry.kind, 'new-program');
});

test('exited-before-read: a private-home location proven by path is not the exception', () => {
    assert.equal(decide(exited({ location: 'private-home', locationByPath: true }), { ...base }).entry.kind, 'new-program');
});

test('a found script keeps the unchanged rule: code location needs no flag', () => {
    const prog = { ...exited({ location: 'code' }), script: { status: 'found', path: '/code/t.js', location: 'code' } };
    assert.equal(decide(prog, { ...base }).action, 'record');
});

// ----- the processor and the status -----

async function rig(t) {
    const directory = await tempDir(t, 'sm-filefields-');
    const clock = createClock();
    const core = await startCore({
        env: { SECURITY_MONITOR_DATA_ROOT: directory, PLOINKY_AGENT_ID: 'agent:AchillesIDE/securityMonitorAgent' },
        now: clock.now, rules, baseline, startStream: false, timers: false,
    });
    t.after(() => core.stop());
    const stream = createStream({ at: clock.now() });
    const w = { core, store: core.store, stream, clock };
    w.feed = (records) => { core.processor.processBatch(asItems(records)); clock.set(Math.max(clock.now(), stream.at)); };
    w.later = (ms) => { stream.advance(ms); clock.set(stream.at); };
    w.status = async () => (await core.dispatch({ op: 'security_monitor_status_get', args: {}, actor: admin })).status;
    return w;
}

test('processor: an exited-before-read script on the code mount flagged by path raises no new-program finding', async (t) => {
    const w = await rig(t);
    const mk = (pid, script) => program(pid, { name: 'node', exe: '/usr/local/bin/node', script });
    const a = mk(50, { status: 'found', path: '/code/a.js', location: 'code' });
    w.feed([w.stream.firstHello(), w.stream.started(a), w.stream.fingerprint(a, 'exe', E), w.stream.fingerprint(a, 'script', 'a'.repeat(64))]);
    w.later(25 * 3_600_000);
    const b = mk(51, { status: 'exited-before-read', path: '/code/b.js', location: 'code', locationByPath: true });
    const c = mk(52, { status: 'exited-before-read', path: '/code/c.js', location: 'other' });
    w.feed([w.stream.started(b), w.stream.fingerprint(b, 'exe', E), w.stream.exited(b), w.stream.started(c), w.stream.fingerprint(c, 'exe', E), w.stream.exited(c)]);
    const found = w.store.listFindings({ rule: 'new-program', limit: 50 }).map((f) => f.program.script.path);
    assert.deepEqual(found, ['/code/c.js'], 'only the unflagged other script is a new program');
});

const blocker = (w, scope, detail, extra = {}) => w.stream.gap({ reason: 'degraded', scope, detail: PREFIX + detail, ...extra });

test('file coverage: blocker gaps give the status field and one Medium banner, and raise no finding', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.firstHello()]);
    assert.deepEqual((await w.status()).fileCoverage, { blocked: false, blockers: [] });
    w.later(1000);
    w.feed([blocker(w, AGENT, 'unverified mount')]);
    const status = await w.status();
    assert.equal(status.fileCoverage.blocked, true);
    assert.deepEqual(status.fileCoverage.blockers.map((b) => [b.scope, b.detail]), [[AGENT, 'unverified mount']]);
    assert.equal(typeof status.fileCoverage.blockers[0].since, 'number');
    const banner = status.banners.find((item) => item.code === 'file-coverage-blocked');
    assert.equal(banner.severity, 'medium');
    assert.equal(banner.message, `Agent files are not fingerprinted or scanned: ${AGENT} (unverified mount). Recreating that agent with \`ploinky restart <agent>\` restores coverage.`);
    assert.equal(w.store.listFindings({ limit: 50 }).length, 0);
    assert.equal(w.store.listGaps({ limit: 10 })[0].detail, PREFIX + 'unverified mount', 'stored like any gap');
});

test('file coverage: a later full snapshot with no repeated gap clears it; a scoped snapshot does not', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.firstHello(), blocker(w, 'all', 'mount table unavailable')]);
    w.later(1000);
    w.feed([w.stream.snapshot([], { scope: AGENT })]);
    assert.equal((await w.status()).fileCoverage.blocked, true, 'a scoped snapshot is not a full one');
    w.later(1000);
    w.feed([w.stream.snapshot([])]);
    const status = await w.status();
    assert.deepEqual(status.fileCoverage, { blocked: false, blockers: [] });
    assert.equal(status.banners.some((item) => item.code === 'file-coverage-blocked'), false);
});

test('file coverage: a gap repeated right after a full snapshot keeps the scope blocked; other gaps do not block', async (t) => {
    const w = await rig(t);
    w.feed([w.stream.firstHello(), blocker(w, AGENT, 'unlisted container'), blocker(w, 'other/agent', 'legacy launch history')]);
    w.later(1000);
    w.feed([w.stream.snapshot([]), blocker(w, AGENT, 'unlisted container'), w.stream.gap({ reason: 'degraded', scope: 'third/agent', detail: 'something else' })]);
    const status = await w.status();
    assert.deepEqual(status.fileCoverage.blockers.map((b) => [b.scope, b.detail]), [[AGENT, 'unlisted container']]);
    assert.equal(status.banners.filter((item) => item.code === 'file-coverage-blocked').length, 1);
});

// ----- the page -----

test('page: the file-coverage banner is plain text', async (t) => {
    const hostile = '<img src=x onerror=alert(1)>';
    const status = normalizeStatus({ status: { stream: { connected: true, ageMs: 1_000 }, storage: {}, deployment: { supported: true }, fileCoverage: { blocked: true, blockers: [{ scope: hostile, detail: 'unverified mount', since: 1 }] } } });
    const conditions = healthConditions(status, { now: 1_000, fetchedAt: 1_000 });
    assert.deepEqual(conditions.map((c) => c.id), ['file-coverage-blocked']);
    assert.equal(conditions[0].text, `Agent files are not fingerprinted or scanned: ${hostile} (unverified mount). Recreating that agent with \`ploinky restart <agent>\` restores coverage.`);
    installDocument(t);
    const root = makeRoot({ 'health-banner': 'div' });
    const view = new SecurityMonitorHealth(root, { callMonitor: async () => ({ ok: true, status: { stream: { connected: true, ageMs: 1_000 }, fileCoverage: { blocked: true, blockers: [{ scope: hostile, detail: 'unverified mount', since: 1 }] } } }), now: () => 1_000, schedule: () => 0, unschedule: () => {} });
    view.initialize();
    await view.refresh();
    const banner = root.byRole('health-banner');
    assert.deepEqual(banner.children.map((child) => child.dataset.condition), ['file-coverage-blocked']);
    assert.match(banner.textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal(JSON.stringify(banner).includes('innerHTML'), false);
});
