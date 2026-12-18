import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { executeLiveAcceptance } from '../lib/liveAcceptance.mjs';
import { verifyPayload } from '../lib/signer.mjs';

function harness(conflictCode = 'request_id_conflict') {
    const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const fixture = { workspace: '/tmp/disposable', box: 'ploinky-box-disposable', boxContainerId: 'box-id', agentContainerIds: { securityProbeAgent: 'probe-id' }, enableGeneration: 'gen', bootId: 'boot', agentRef: 'repo/probe' };
    const runs = new Map(), requests = new Map(), calls = [];
    let next = 0;
    const probe = { async tool(name, args) {
        calls.push(name);
        if (name === 'security_probe_run_start') {
            if (requests.has(args.requestId)) {
                if (args.preSnapshot) { const error = new Error('conflict'); error.code = conflictCode; throw error; }
                return requests.get(args.requestId);
            }
            const started = { runId: `run-${++next}`, requestId: args.requestId, challenge: 'challenge', artifactDigest: 'a'.repeat(64) };
            requests.set(args.requestId, started);
            runs.set(started.runId, { ...started, actorId: 'actual-requester', stage: 'Requested', cleanupState: 'pending', scenarioId: args.scenarioId, presetId: args.presetId });
            return started;
        }
        if (name === 'security_probe_history') return { runs: [runs.get(args.runId)] };
        if (name === 'security_probe_run_admit') {
            assert.equal(verifyPayload(args.grant, args.signature, keys.publicKey).ok, true);
            assert.equal(args.grant.actorId, 'actual-requester');
            assert.equal(args.grant.boxId, 'box-id');
            Object.assign(runs.get(args.runId), { stage: next === 3 ? 'Running' : 'Awaiting evidence', cleanupState: next === 3 ? 'pending' : 'cleaned', startedAt: 1, releasedAt: 2, measuredAt: 3 });
            return { released: true };
        }
        if (name === 'security_probe_run_heartbeat') { assert.equal(verifyPayload(args.heartbeat, args.signature, keys.publicKey).ok, true); return { alive: true }; }
        if (name === 'security_probe_run_evaluate') {
            runs.get(args.runId).stage = 'Completed';
            return { verified: true, verdict: 'DETECTED', detail: { assertionsPassed: true, actual: { rule: 'R2', finding: { id: '42', rule: 'R2', owner: 'probe' }, occurrence: { findingId: '42' } } } };
        }
        if (name === 'security_probe_stop_all') { Object.assign(runs.get(`run-${next}`), { stage: 'Cancelled', cleanupState: 'cleaned' }); return { accepted: true, stopId: 'stop-exact' }; }
        if (name === 'security_probe_reconcile') {
            assert.equal(verifyPayload(args.reconciliation, args.signature, keys.publicKey).ok, true);
            assert.deepEqual(args.reconciliation.stopIds, ['stop-exact']);
            return { acknowledged: true, reconciledStops: ['stop-exact'], cleared: true };
        }
        throw new Error(`unexpected ${name}`);
    } };
    const observer = {
        async captureBaseline() { return { capturedAtMs: 1 }; },
        async collect() { return { evidenceEnvelope: { actual: true }, signature: 'signed' }; },
        async verifyCleanup() { return { ok: true }; },
        async close() { calls.push('close'); },
    };
    const sessions = { probe, monitor: { tool() {} },
        async verifyStaleTarget({ finding }) { assert.equal(finding.id, '42'); calls.push('stale'); return { ok: true, statusCode: 409, outcome: 'stale_target', auditVerified: true, identityVerified: true }; },
        async verifyMarketplaceStop() { calls.push('stop'); return { ok: true, statusCode: 200, outcome: 'disabled', auditVerified: true, identityVerified: true }; },
    };
    return { fixture, sessions, observer, calls, keyPair: { privateKeyPem: keys.privateKey, publicKeyPem: keys.publicKey }, sourceRevisions: { explorer: 'rev', ploinky: 'rev' }, guard: { ok: true, workspace: fixture.workspace, checks: { fixtureIdentity: { ok: true, boxContainerId: fixture.boxContainerId, enableGeneration: fixture.enableGeneration } } }, pollMs: 1, timeoutMs: 50 };
}

test('serial runs use signed requester, evidence and exact recovery before Marketplace', async () => {
    const h = harness();
    const cases = await executeLiveAcceptance(h);
    assert.deepEqual(cases.filter((item) => item.status !== 'PASS'), []);
    assert.deepEqual(h.calls.filter((name) => ['stale', 'stop', 'close'].includes(name)), ['stale', 'stop', 'close']);
    assert.equal(h.calls.filter((name) => name === 'security_probe_run_admit').length, 3);
});

test('unrelated rejection cannot satisfy conflict and later cases are blocked', async () => {
    const h = harness('access_denied');
    const cases = await executeLiveAcceptance(h);
    assert.equal(cases.find((item) => item.id === 't6.positive_1').status, 'FAIL');
    assert.equal(cases.find((item) => item.id === 't6.stale_target').status, 'BLOCKED');
    assert.ok(!h.calls.includes('stale'));
});

test('no guard means no public probe requests', async () => {
    const h = harness(); h.guard = null;
    const cases = await executeLiveAcceptance(h);
    assert.equal(cases[0].status, 'FAIL');
    assert.deepEqual(h.calls, ['close']);
});

test('cleanup failure blocks recovery acknowledgement and downstream operations', async () => {
    const h = harness();
    h.observer.verifyCleanup = async () => ({ ok: false });
    const cases = await executeLiveAcceptance(h);
    assert.equal(cases.find((item) => item.id === 't6.positive_1').status, 'FAIL');
    assert.equal(cases.find((item) => item.id === 't6.failure_cleanup').status, 'BLOCKED');
    assert.ok(!h.calls.includes('security_probe_reconcile'));
    assert.ok(!h.calls.includes('stale'));
});

test('a rejected evidence evaluation cannot pass or reach Marketplace', async () => {
    const h = harness();
    const original = h.sessions.probe.tool;
    h.sessions.probe.tool = async (name, args) => {
        if (name === 'security_probe_run_evaluate') return { verified: false, verdict: 'INCONCLUSIVE' };
        return original(name, args);
    };
    const cases = await executeLiveAcceptance(h);
    assert.equal(cases.find((item) => item.id === 't6.positive_1').status, 'FAIL');
    assert.equal(cases.find((item) => item.id === 't6.marketplace_stop').status, 'BLOCKED');
    assert.ok(!h.calls.includes('stop'));
});

test('lost Stop acknowledgement never triggers a second Stop', async () => {
    const h = harness();
    const original = h.sessions.probe.tool;
    let stops = 0;
    h.sessions.probe.tool = async (name, args) => {
        if (name === 'security_probe_stop_all') { stops++; throw new Error('transport failed'); }
        return original(name, args);
    };
    const cases = await executeLiveAcceptance(h);
    assert.equal(stops, 1);
    assert.equal(cases.find((item) => item.id === 't6.failure_cleanup').status, 'BLOCKED');
    assert.equal(cases.find((item) => item.id === 't6.marketplace_stop').status, 'BLOCKED');
});

test('lost committed Stop acknowledgement remains unresolved even when run is cleaned', async () => {
    const h = harness();
    const original = h.sessions.probe.tool;
    let stops = 0;
    h.sessions.probe.tool = async (name, args) => {
        if (name === 'security_probe_stop_all') { stops++; await original(name, args); throw new Error('ack lost'); }
        return original(name, args);
    };
    const cases = await executeLiveAcceptance(h);
    assert.equal(stops, 1);
    assert.equal(cases.find((item) => item.id === 't6.failure_cleanup').status, 'BLOCKED');
    assert.equal(cases.find((item) => item.id === 't6.interruption_recovery').status, 'FAIL');
    assert.ok(!h.calls.includes('security_probe_reconcile'));
});

test('lost reconciliation acknowledgement remains unresolved even when run is cleaned', async () => {
    const h = harness();
    const original = h.sessions.probe.tool;
    let reconciles = 0;
    h.sessions.probe.tool = async (name, args) => {
        if (name === 'security_probe_reconcile') { reconciles++; await original(name, args); throw new Error('ack lost'); }
        return original(name, args);
    };
    const cases = await executeLiveAcceptance(h);
    assert.equal(reconciles, 1);
    assert.equal(cases.find((item) => item.id === 't6.failure_cleanup').status, 'BLOCKED');
    assert.equal(cases.find((item) => item.id === 't6.interruption_recovery').status, 'FAIL');
});
