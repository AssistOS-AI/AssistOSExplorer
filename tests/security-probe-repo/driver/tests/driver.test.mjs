import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    buildAcceptanceReport,
    checkLiveExecutionUnlock,
    runT6Acceptance,
    runVerifyGuard,
    verifyDuplicateRequestIdempotency,
    verifyMarketplaceStopStaleTarget,
} from '../lib/acceptanceRunner.mjs';
import {
    captureSnapshot,
    collectRunEvidence,
    compareEffectivePolicy,
    deriveExpectedPolicy,
} from '../lib/evidenceCollector.mjs';
import {
    PROTECTED_WORKSPACES,
    checkA5Readiness,
    checkEnvironmentSafety,
    checkGuard,
    checkHardwareLimitsPreflight,
    checkStorageQuotas,
    evaluateLiveAdmissionGuard,
    verifyBoxMountsWorkspace,
    verifyContainerCgroupLeaf,
    verifyFixtureIdentity,
    verifyWorkspaceRealPath,
} from '../lib/guard.mjs';
import {
    probeSecondWriterBlocked,
    readJournalFile,
    SetupJournal,
} from '../lib/setupJournal.mjs';
import {
    generateDriverKeyPair,
    loadDriverKeyPair,
    signAdmissionGrant,
    signEvidenceEnvelope,
    signHeartbeat,
    signJournalBegin,
    signJournalMark,
    signReconcile,
    verifyPayload,
} from '../lib/signer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_DIR = path.resolve(HERE, '..');

function makeTempDir(t, prefix = 'secprobe-driver-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeValidDisposableEnv(workspace) {
    const base = path.basename(workspace);
    return {
        SECMON_ACCEPTANCE_AUTHORIZED: '1',
        SECMON_BOX_NAME: `ploinky-box-${base}`,
        SECMON_WORKSPACE: workspace,
        SECMON_BASE_URL: 'http://127.0.0.1:19420',
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
    };
}

function makeValidFixture(workspace) {
    const base = path.basename(workspace);
    const box = `ploinky-box-${base}`;
    return {
        authorized: '1',
        box,
        workspace,
        inspectedBox: [
            {
                Id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
                Name: `/${box}`,
                State: { Running: true },
                Mounts: [{ Source: workspace, Destination: workspace }],
            },
        ],
        origin: 'local-disposable-fixture',
        dedicatedOwner: true,
        ownerId: 'operator-run-1',
        enableGeneration: 42,
        agentContainerIds: {
            securityMonitorAgent: '1111111111111111111111111111111111111111111111111111111111111111',
            securityProbeAgent: '2222222222222222222222222222222222222222222222222222222222222222',
        },
        imageDigests: {
            securityMonitorAgent: `sha256:${'a'.repeat(64)}`,
            securityProbeAgent: `sha256:${'b'.repeat(64)}`,
        },
        sourceRevisions: {
            explorer: 'e54cd0ea98a8126a99d7a8ebec1c6cfc6fe140c1',
            ploinky: '14c92ed6992a06b7fc3c7c42cf3b562c78305492',
            probe: '0123456789abcdef0123456789abcdef01234567',
        },
    };
}

function makeValidPreflight() {
    return {
        gate: 'on',
        prepared: true,
        backendReady: true,
        nestedCgroupfs: true,
        controllers: ['cpu', 'memory', 'pids'],
        envelope: {
            cpus: 4,
            memory: '4096m',
            pidsLimit: 2048,
        },
    };
}

function makeValidQuotas() {
    return {
        rootScratch: {
            enforced: true,
            verifiedWithRunnerDown: true,
            limitBytes: 192 * 1024 * 1024,
            independentMount: true,
            sameDeviceAsTmp: false,
        },
        tmpScratch: {
            enforced: true,
            verifiedWithRunnerDown: true,
            limitBytes: 192 * 1024 * 1024,
            independentMount: true,
            sameDeviceAsTmp: false,
        },
        dbVolume: {
            enforced: true,
            verifiedWithRunnerDown: true,
            limitBytes: 64 * 1024 * 1024,
        },
    };
}

test('guard: enforces protected boxes, workspaces, ports, realpath, and fixture identity', (t) => {
    const tmpRoot = makeTempDir(t);
    const ws = path.join(tmpRoot, 'secmon-acceptance-alpha');
    fs.mkdirSync(ws, { recursive: true });
    const realWs = fs.realpathSync(ws);

    assert.equal(checkGuard({ authorized: '0', box: 'ploinky-box-secmon-acceptance-alpha', workspace: realWs, baseUrl: 'http://127.0.0.1:19420' }).code, 'unauthorized_acceptance');
    assert.equal(checkGuard({ authorized: '1', box: 'ploinky-box-file-parser-ccefd59995ab', workspace: realWs, baseUrl: 'http://127.0.0.1:19420' }).code, 'protected_box');
    assert.equal(checkGuard({ authorized: '1', box: 'ploinky-box-dp-e2e-something', workspace: realWs, baseUrl: 'http://127.0.0.1:19420' }).code, 'protected_box');
    assert.equal(checkGuard({ authorized: '1', box: 'ploinky-box-secmon-acceptance-alpha', workspace: PROTECTED_WORKSPACES[0], baseUrl: 'http://127.0.0.1:19420' }).code, 'protected_workspace');
    assert.equal(checkGuard({ authorized: '1', box: 'ploinky-box-secmon-acceptance-alpha', workspace: realWs, baseUrl: 'http://127.0.0.1:8080' }).code, 'protected_port');

    // Symlink workspace must be refused by realpath verification.
    const symlinkWs = path.join(tmpRoot, 'secmon-acceptance-link');
    fs.symlinkSync(realWs, symlinkWs);
    const linkCheck = verifyWorkspaceRealPath(symlinkWs);
    assert.equal(linkCheck.ok, false);
    assert.equal(linkCheck.code, 'workspace_symlink');

    const env = makeValidDisposableEnv(realWs);
    const fixture = makeValidFixture(realWs);
    const preflight = makeValidPreflight();
    const quotas = makeValidQuotas();

    const ok = evaluateLiveAdmissionGuard({ env, fixture, preflight, quotas });
    assert.equal(ok.ok, true);

    // Tampered mount or generation must fail.
    const badMount = verifyBoxMountsWorkspace(
        [{ Id: fixture.inspectedBox[0].Id, Name: `/${fixture.box}`, State: { Running: true }, Mounts: [{ Source: '/tmp', Destination: realWs }] }],
        { box: fixture.box, workspace: realWs },
    );
    assert.equal(badMount.ok, false);
    assert.equal(badMount.code, 'box_mount_mismatch');

    const badRev = verifyFixtureIdentity({
        ...fixture,
        expectedSourceRevisions: { explorer: 'deadbeef' },
    });
    assert.equal(badRev.ok, false);
    assert.equal(badRev.code, 'source_revision_mismatch');
});

test('guard: refuses gate_off, pinned disposable-limited on shared/prod, cgroup leaf mismatches, and missing quotas', (t) => {
    const tmpRoot = makeTempDir(t);
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'secmon-acceptance-')));

    // External gate_off refusal even when agent cannot start.
    const gateOff = checkHardwareLimitsPreflight({ gate: 'off', agentRef: 'securityProbeAgent' });
    assert.equal(gateOff.ok, false);
    assert.equal(gateOff.code, 'gate_off');
    assert.equal(gateOff.hardwareOutcome.reasonCode, 'gate_off');

    // Missing controller & unlimited/mismatched cgroup leaf.
    const missingCtrl = checkHardwareLimitsPreflight({ ...makeValidPreflight(), controllers: ['memory', 'pids'] });
    assert.equal(missingCtrl.ok, false);
    assert.equal(missingCtrl.code, 'missing_controller');

    const badLeaf = verifyContainerCgroupLeaf({
        leafPath: '/ploinky/leaf1',
        cgroupParent: '/ploinky',
        cpuMax: 'max 100000',
        memoryMax: '1610612736',
        pidsMax: '512',
    });
    assert.equal(badLeaf.ok, false);
    assert.equal(badLeaf.code, 'cgroup_leaf_mismatch');

    const goodLeaf = verifyContainerCgroupLeaf({
        leafPath: '/ploinky/leaf1',
        cgroupParent: '/ploinky',
        cpuMax: '200000 100000',
        memoryMax: String(1536 * 1024 * 1024),
        pidsMax: '512',
    });
    assert.equal(goodLeaf.ok, true);

    // Storage quotas lock live execution when missing or exceeding caps.
    const badQuotas = checkStorageQuotas({
        ...makeValidQuotas(),
        tmpScratch: { enforced: false, verifiedWithRunnerDown: false, limitBytes: 256 * 1024 * 1024 },
    });
    assert.equal(badQuotas.ok, false);
    assert.equal(badQuotas.code, 'storage_quotas_missing');

    // Pinned disposable-limited role on prod/qa/dev/default/shared is STILL refused.
    for (const profile of ['default', 'dev', 'qa', 'prod']) {
        const res = checkEnvironmentSafety({
            PLOINKY_ROLE: 'disposable-limited',
            PLOINKY_PROFILE: profile,
            SECMON_WORKSPACE: ws,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'shared_environment_rejected');
    }
    const prodFlag = evaluateLiveAdmissionGuard({
        env: { ...makeValidDisposableEnv(ws), PLOINKY_ROLE: 'disposable-limited', PLOINKY_PROD: '1' },
        fixture: makeValidFixture(ws),
        preflight: makeValidPreflight(),
        quotas: makeValidQuotas(),
    });
    assert.equal(prodFlag.ok, false);
    assert.equal(prodFlag.code, 'shared_environment_rejected');
});

test('guard: checkA5Readiness stays a5_pending_fixture_review unless all prerequisites are proven', () => {
    assert.equal(checkA5Readiness().code, 'a5_pending_fixture_review');
    assert.equal(checkA5Readiness({
        reviewed: true,
        reviewApprovalId: 'rev-1',
        preservedPolicyLists: ['off', 'scanPrivateHome'], // missing diskMetrics
        preservesOffAgentGuard: true,
        uniqueRevisions: true,
        recoveryCleanupVerified: true,
    }).code, 'a5_pending_fixture_review');

    const ready = checkA5Readiness({
        reviewed: true,
        reviewApprovalId: 'rev-2026-12-17',
        preservedPolicyLists: ['off', 'scanPrivateHome', 'diskMetrics'],
        preservesOffAgentGuard: true,
        uniqueRevisions: true,
        recoveryCleanupVerified: true,
    });
    assert.equal(ready.ok, true);
    assert.equal(ready.code, 'a5_ready');
});

test('signer: generates 0o600/0o644 Ed25519 keys outside workspace/browser and verifies/rejects tampered envelopes', (t) => {
    const tmpRoot = makeTempDir(t);
    const workspace = path.join(tmpRoot, 'secmon-acceptance-keys');
    const agentRoot = path.join(tmpRoot, 'securityProbeAgent');
    const keyDir = path.join(tmpRoot, 'driver-keys');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(agentRoot, { recursive: true });

    // Refuses key paths inside workspace, agentRoot, or browser dirs.
    assert.throws(
        () => generateDriverKeyPair({
            privateKeyPath: path.join(workspace, 'priv.pem'),
            publicKeyPath: path.join(keyDir, 'pub.pem'),
            workspace,
            agentRoot,
        }),
        /outside/,
    );
    assert.throws(
        () => generateDriverKeyPair({
            privateKeyPath: path.join(keyDir, 'priv.pem'),
            publicKeyPath: path.join(agentRoot, 'IDE-plugins', 'security-probe', 'pub.pem'),
            workspace,
            agentRoot,
        }),
        /outside/,
    );

    const privPath = path.join(keyDir, 'driver-private.pem');
    const pubPath = path.join(keyDir, 'driver-public.pem');
    const keys = generateDriverKeyPair({ privateKeyPath: privPath, publicKeyPath: pubPath, workspace, agentRoot });
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(pubPath).mode & 0o777, 0o644);

    const loaded = loadDriverKeyPair({ privateKeyPath: privPath, publicKeyPath: pubPath, workspace, agentRoot });
    assert.equal(loaded.keyId, keys.keyId);

    const { grant, signature } = signAdmissionGrant(
        {
            workspace,
            box: 'ploinky-box-secmon-acceptance-keys',
            containerId: 'c'.repeat(64),
            enableGeneration: 7,
            supervisorBootId: 'boot-123',
            challenge: 'chal-xyz',
            actorId: 'admin-1',
            runId: 'r001122334455',
            scenarioId: 'r2-temp-exec',
            presetId: 'fast',
            artifactDigest: 'd'.repeat(64),
            limits: { cpus: '2', memory: '1536m', pidsLimit: 512 },
            baselineDigest: 'e'.repeat(64),
        },
        loaded.privateKeyPem,
        { keyId: loaded.keyId },
    );
    assert.equal(verifyPayload(grant, signature, loaded.publicKeyPem).ok, true);

    const tamperedGrant = { ...grant, challenge: 'chal-tampered' };
    assert.equal(verifyPayload(tamperedGrant, signature, loaded.publicKeyPem).ok, false);

    const hb = signHeartbeat(
        {
            runId: 'r001122334455',
            seq: 1,
            workspace,
            box: 'ploinky-box-secmon-acceptance-keys',
            containerId: 'c'.repeat(64),
            bootId: 'boot-123',
            enableGeneration: 7,
            actorId: 'admin-1',
        },
        loaded.privateKeyPem,
    );
    assert.equal(hb.heartbeat.intervalMs, 5000);
    assert.equal(hb.heartbeat.lossDeadlineMs, 15000);
    assert.equal(verifyPayload(hb.heartbeat, hb.signature, loaded.publicKeyPem).ok, true);

    assert.throws(
        () => signHeartbeat({ runId: 'r001122334455', seq: 1, workspace, box: 'b', bootId: 'boot-1', enableGeneration: 7, actorId: 'admin-1' }, loaded.privateKeyPem),
        (err) => err.code === 'missing_binding_field',
    );
    assert.throws(
        () => signHeartbeat({ runId: 'r001122334455', seq: 1, workspace, box: 'b', containerId: 'c'.repeat(64), enableGeneration: 7, actorId: 'admin-1' }, loaded.privateKeyPem),
        (err) => err.code === 'missing_binding_field',
    );

    // Refuses signing uncollected evidence.
    assert.throws(
        () => signEvidenceEnvelope({ runId: 'r001122334455', requestId: 'req-1' }, loaded.privateKeyPem),
        /uncollected_evidence|Cannot sign evidence/,
    );

    const jb = signJournalBegin({
        journalId: 'sj_1',
        operationId: 'op_1',
        actorId: 'admin-1',
        workspace,
        box: 'ploinky-box-secmon-acceptance-keys',
        containerId: 'c'.repeat(64),
        bootId: 'boot-123',
        enableGeneration: 7,
        expectedState: 'none',
        originalValues: { relearnMinutes: 60 },
        intendedValues: { relearnMinutes: 1 },
        recoveryOwner: 'admin-1',
    }, loaded.privateKeyPem);
    assert.equal(verifyPayload(jb.journal, jb.signature, loaded.publicKeyPem).ok, true);

    const jm = signJournalMark({
        journalId: 'sj_1',
        operationId: 'op_1',
        actorId: 'admin-1',
        workspace,
        box: 'ploinky-box-secmon-acceptance-keys',
        containerId: 'c'.repeat(64),
        bootId: 'boot-123',
        enableGeneration: 7,
        expectedState: 'write-pending',
        nextState: 'temporary-verified',
    }, loaded.privateKeyPem);
    assert.equal(verifyPayload(jm.mark, jm.signature, loaded.publicKeyPem).ok, true);

    const rec = signReconcile({
        actorId: 'admin-1',
        workspace,
        box: 'ploinky-box-secmon-acceptance-keys',
        containerId: 'c'.repeat(64),
        bootId: 'boot-123',
        enableGeneration: 7,
        targetType: 'setup_journal',
        targetId: 'sj_1',
        resolution: 'restored-verified',
        outcome: 'reconciled',
    }, loaded.privateKeyPem);
    assert.equal(verifyPayload(rec.reconciliation, rec.signature, loaded.publicKeyPem).ok, true);
});

test('evidenceCollector: enforces 500-row completeness, detects Monitor restart/gaps, verifies effective policy & rejects stale ack', async (t) => {
    const tmpRoot = makeTempDir(t);
    const keyDir = path.join(tmpRoot, 'keys');
    const keys = generateDriverKeyPair({
        privateKeyPath: path.join(keyDir, 'priv.pem'),
        publicKeyPath: path.join(keyDir, 'pub.pem'),
    });

    const agents = [
        { agent: 'repo/strictAgent', monitoring: { enabled: true }, scanPrivateHome: true, learning: { state: 'normal' } },
        { agent: 'repo/offAgent', monitoring: { enabled: false }, scanPrivateHome: false, learning: { state: 'normal' } },
    ];
    const settings = {
        learningWindowHours: 24,
        relearnMinutes: 60,
        retention: { findingsDays: 30 },
        knownBad: ['deadbeef'],
        ai: { model: '' },
        resourceAlerts: {
            diskIo: { enabled: false },
            diskWritten: { enabled: false },
            diskFootprint: { enabled: false },
        },
        privateHomeScan: { 'repo/strictAgent': true },
    };

    const derived = deriveExpectedPolicy({ agents, settings });
    assert.deepEqual(derived, { off: ['repo/offAgent'], scanPrivateHome: ['repo/strictAgent'], diskMetrics: [] });

    // Router hello omits empty diskMetrics -> treated as [].
    const policyOk = compareEffectivePolicy({
        agents,
        settings,
        helloPolicy: { revision: 12, off: ['repo/offAgent'], scanPrivateHome: ['repo/strictAgent'] },
        monitorStatusPolicy: { revision: 12, ackedAt: 5000, notApplied: false },
        routerAudit: [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 12 }],
        minAckedAt: 4000,
    });
    assert.equal(policyOk.ok, true);

    // Stale policy ack must fail.
    const staleAck = compareEffectivePolicy({
        agents,
        settings,
        helloPolicy: { revision: 12, off: ['repo/offAgent'], scanPrivateHome: ['repo/strictAgent'] },
        monitorStatusPolicy: { revision: 12, ackedAt: 3000, notApplied: false },
        routerAudit: [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 12 }],
        minAckedAt: 4000,
    });
    assert.equal(staleAck.ok, false);
    assert.equal(staleAck.code, 'policy_verification_failed');

    // Mock session returning 500 findings (truncated) and behavior not_found.
    let findingCount = 500;
    let monitorPid = 101;
    let streamGap = true;
    const toolCalls = [];
    const session = {
        async tool(name, args) {
            toolCalls.push({ name, args });
            if (name === 'security_monitor_status_get') {
                return {
                    status: {
                        now: 6000,
                        stream: { connected: true, epoch: 'ep-1', lastRecordAt: 5900, processingError: null },
                        coverage: { gaps: [] },
                        policy: { revision: 12, ackedAt: 5000, notApplied: false },
                    },
                };
            }
            if (name === 'security_monitor_agents_list') return { agents };
            if (name === 'security_monitor_settings_get') return { settings };
            if (name === 'security_monitor_findings_list') {
                const rows = Array.from({ length: findingCount }, (_, idx) => ({
                    id: idx + 1,
                    dedupeKey: `k-${idx + 1}`,
                    count: 1,
                    secretToken: 'should-be-redacted',
                }));
                return { findings: rows, count: rows.length };
            }
            if (name === 'security_monitor_finding_get') {
                return { finding: { id: args.id, dedupeKey: `k-${args.id}`, count: 1 } };
            }
            if (name === 'security_monitor_programs_list') {
                return { programs: [{ key: 'prog-1' }], total: 2 }; // truncated!
            }
            if (name === 'security_monitor_behavior_profile_get') {
                const err = new Error('Profile not_found');
                err.code = 'not_found';
                throw err;
            }
            throw new Error(`Unexpected tool ${name}`);
        },
    };

    const pre = await captureSnapshot({
        session,
        agent: 'repo/strictAgent',
        monitorIdentityProbe: async () => ({ pid: 101, startedAt: 1000 }),
        streamProbe: async () => ({
            hello: { epoch: 'ep-1', policy: { revision: 12, off: ['repo/offAgent'], scanPrivateHome: ['repo/strictAgent'] } },
            records: [{ e: 'ep-1', s: 1, at: 4500 }],
            lastCursor: 'ep-1:1',
        }),
    });
    assert.equal(pre.findings.truncated, true);
    assert.equal(pre.findings.complete, false);
    assert.equal(pre.programs.truncated, true);
    assert.equal(pre.programs.complete, false);
    assert.equal(pre.behaviorProfile.status, 'not_found');
    assert.equal(pre.findings.findings[0].secretToken, '[REDACTED]');

    // Simulate Monitor restart + stream sequence gap on post collection.
    monitorPid = 202;
    findingCount = 1;
    const postEvidence = await collectRunEvidence({
        session,
        agent: 'repo/strictAgent',
        preBaseline: pre,
        runIdentity: {
            runId: 'r001122334455',
            requestId: 'req-1',
            scenarioId: 'r2-temp-exec',
            presetId: 'fast',
            actorId: 'admin-1',
            workspace: '/tmp/secmon-acceptance-1',
            box: 'ploinky-box-secmon-acceptance-1',
            containerId: 'c'.repeat(64),
            bootId: 'boot-123',
            enableGeneration: 7,
        },
        sourceRevisions: { explorer: 'e54cd0e', ploinky: '14c92ed' },
        monitorIdentityProbe: async () => ({ pid: monitorPid, startedAt: 5500 }),
        streamProbe: async () => ({
            hello: { epoch: 'ep-1', policy: { revision: 12, off: ['repo/offAgent'], scanPrivateHome: ['repo/strictAgent'] } },
            records: streamGap
                ? [{ e: 'ep-1', s: 2, at: 5500 }, { e: 'ep-1', s: 4, at: 5800 }]
                : [{ e: 'ep-1', s: 2, at: 5500 }],
            lastCursor: 'ep-1:4',
        }),
        routerAuditProbe: async () => [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 12 }],
        minPolicyAckedAt: 4000,
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });

    assert.equal(verifyPayload(postEvidence.evidenceEnvelope, postEvidence.signature, keys.publicKeyPem).ok, true);
    assert.equal(postEvidence.completeness.monitorStable, false);
    assert.equal(postEvidence.completeness.streamContiguous, false);
    assert.equal(postEvidence.completeness.findingsComplete, false);
    assert.ok(postEvidence.uncertainty.some((u) => u.code === 'monitor_restarted'));
    assert.ok(postEvidence.uncertainty.some((u) => u.code === 'stream_discontinuity'));
    assert.ok(postEvidence.missingFields.includes('behaviorProfile:not_found'));
    assert.equal(postEvidence.evidenceEnvelope.source.directSqliteAccess, false);
    assert.ok(toolCalls.some((c) => c.name === 'security_monitor_findings_list' && c.args.status === 'all' && c.args.limit === 500));
});

test('setupJournal: second-writer probe, firstSeenAt === null refusal, happy path, 60->1->7 competing write freeze, and crash recoveries', async (t) => {
    const tmpRoot = makeTempDir(t);
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'secmon-acceptance-')));
    const box = `ploinky-box-${path.basename(workspace)}`;
    const keyDir = path.join(tmpRoot, 'keys');
    const keys = generateDriverKeyPair({
        privateKeyPath: path.join(keyDir, 'priv.pem'),
        publicKeyPath: path.join(keyDir, 'pub.pem'),
        workspace,
    });

    // 1. Second-writer probe refuses if second client can write.
    const unblocked = await probeSecondWriterBlocked({
        exclusiveBoundary: true,
        secondWriterAttempt: async () => ({ ok: true, blocked: false }),
    });
    assert.equal(unblocked.ok, false);
    assert.equal(unblocked.code, 'second_writer_not_blocked');

    const blocked = await probeSecondWriterBlocked({
        exclusiveBoundary: true,
        secondWriterAttempt: async () => ({ ok: false, blocked: true, code: 'exclusive_lock_active' }),
    });
    assert.equal(blocked.ok, true);

    // Helper creating stateful simulated Monitor + Probe sessions.
    function createSimSessions({
        firstSeenAt = 1000,
        relearnMinutes = 60,
        failRunnerAck = false,
        dropWriteResponse = false,
        dropRestoreResponse = false,
        competingWriteDuringSeed = null,
    } = {}) {
        const state = {
            relearnMinutes,
            learningState: 'normal',
            firstSeenAt,
            programs: [],
            runnerJournal: null,
            reconciles: [],
            settingsWrites: [],
        };
        const monitorSession = {
            async tool(name, args) {
                if (name === 'security_monitor_agents_list') {
                    return {
                        agents: [{
                            agent: 'repo/strictAgent',
                            monitoring: { enabled: true },
                            scanPrivateHome: false,
                            learning: { state: state.learningState },
                            firstSeenAt: state.firstSeenAt,
                        }],
                    };
                }
                if (name === 'security_monitor_settings_get') {
                    return {
                        settings: {
                            relearnMinutes: state.relearnMinutes,
                            resourceAlerts: { diskIo: { enabled: false }, diskWritten: { enabled: false }, diskFootprint: { enabled: false } },
                            privateHomeScan: {},
                        },
                    };
                }
                if (name === 'security_monitor_status_get') {
                    return { status: { policy: { revision: 5, ackedAt: 1000, notApplied: false } } };
                }
                if (name === 'security_monitor_settings_update') {
                    state.settingsWrites.push(args.relearnMinutes);
                    state.relearnMinutes = args.relearnMinutes;
                    if (dropWriteResponse && args.relearnMinutes === 1) {
                        throw new Error('ECONNRESET: lost write response');
                    }
                    if (dropRestoreResponse && args.relearnMinutes === 60) {
                        throw new Error('ECONNRESET: lost restore response');
                    }
                    return { settings: { relearnMinutes: state.relearnMinutes } };
                }
                if (name === 'security_monitor_agent_learn_again') {
                    state.learningState = 'learning';
                    return { agent: { agent: args.agent, learning: { state: 'learning' } } };
                }
                if (name === 'security_monitor_programs_list') {
                    return { programs: state.programs, total: state.programs.length };
                }
                throw new Error(`Unexpected monitor tool ${name}`);
            },
        };
        const probeSession = {
            async tool(name, args) {
                if (failRunnerAck) return { ok: false, acknowledged: false };
                if (name === 'security_probe_journal_begin') {
                    state.runnerJournal = { ...args.journal, state: 'write-pending' };
                    return { ok: true, acknowledged: true };
                }
                if (name === 'security_probe_journal_mark') {
                    state.runnerJournal = { ...(state.runnerJournal || {}), state: args.mark.nextState };
                    return { ok: true, acknowledged: true };
                }
                if (name === 'security_probe_reconcile') {
                    state.reconciles.push(args.reconciliation);
                    return { ok: true, acknowledged: true };
                }
                throw new Error(`Unexpected probe tool ${name}`);
            },
        };
        return { state, monitorSession, probeSession, competingWriteDuringSeed };
    }

    const baseOpts = (sub) => ({
        journalPath: path.join(tmpRoot, sub, 'journal.json'),
        lockPath: path.join(tmpRoot, sub, 'driver.lock'),
        workspace,
        box,
        containerId: 'c'.repeat(64),
        bootId: 'boot-123',
        enableGeneration: 9,
        actorId: 'admin-1',
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });
    assert.throws(
        () => new SetupJournal({ journalPath: path.join(tmpRoot, 'bad', 'j.json'), lockPath: path.join(tmpRoot, 'bad', 'l.lock'), workspace, box, enableGeneration: 9, actorId: 'admin-1', privateKeyPem: keys.privateKeyPem }),
        (err) => err.code === 'missing_binding_field',
    );
    const exclusivity = {
        exclusiveBoundary: true,
        secondWriterAttempt: async () => ({ blocked: true, code: 'refused' }),
    };

    // 2. Refuses firstSeenAt === null before calling learn_again.
    {
        const { monitorSession, probeSession } = createSimSessions({ firstSeenAt: null });
        const sj = new SetupJournal(baseOpts('unseen'));
        await assert.rejects(
            () => sj.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                seedFn: async () => ({ ok: true }),
            }),
            (err) => err.code === 'agent_not_yet_seen',
        );
        assert.equal(fs.existsSync(baseOpts('unseen').lockPath), false);
    }

    // 3. Denies admission if runner journal fails to acknowledge.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ failRunnerAck: true });
        const sj = new SetupJournal(baseOpts('no-ack'));
        await assert.rejects(
            () => sj.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                seedFn: async () => ({ ok: true }),
            }),
            (err) => err.code === 'journal_ack_failed',
        );
        assert.equal(state.settingsWrites.length, 0);
        assert.equal(readJournalFile(baseOpts('no-ack').journalPath).beginUncertain, true);
        assert.equal(fs.existsSync(baseOpts('no-ack').lockPath), true);
    }

    // 4. Happy path prepareAndSeed + restore + policy ack verification.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60 });
        const sj = new SetupJournal(baseOpts('happy'));
        const res = await sj.prepareAndSeed({
            monitorSession,
            probeSession,
            agent: 'repo/strictAgent',
            exclusivity,
            checkContinuity: async () => ({ ok: true }),
            expectedSeed: { key: 'seed-key-1', exeSha256: 'a'.repeat(64), scriptSha256: 'b'.repeat(64) },
            pollIntervalMs: 5,
            seedFn: async ({ setupGeneration }) => {
                assert.equal(setupGeneration, '9');
                state.programs.push({ key: 'seed-key-1', exeSha256: 'a'.repeat(64), scriptSha256: 'b'.repeat(64) });
                state.learningState = 'normal';
                return { seeded: true };
            },
            policyMonitor: async () => ({
                agents: [{ agent: 'repo/strictAgent', monitoring: { enabled: true }, scanPrivateHome: false }],
                settings: { resourceAlerts: { diskIo: { enabled: false }, diskWritten: { enabled: false }, diskFootprint: { enabled: false } } },
                helloPolicy: { revision: 5, off: [], scanPrivateHome: [] },
                monitorStatusPolicy: { revision: 5, ackedAt: Date.now() + 1000, notApplied: false },
                routerAudit: [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 5 }],
            }),
        });
        assert.equal(res.ok, true);
        assert.equal(res.journal.state, 'restored-verified');
        assert.equal(state.relearnMinutes, 60);
        assert.equal(state.runnerJournal.state, 'restored-verified');
        assert.equal(fs.existsSync(baseOpts('happy').lockPath), false);
    }

    // 5. 60 -> 1 -> 7 competing write freeze WITHOUT overwriting 7!
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60 });
        const sj = new SetupJournal(baseOpts('competing-7'));
        await assert.rejects(
            () => sj.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                checkContinuity: async () => ({ ok: true }),
                pollIntervalMs: 5,
                seedFn: async () => {
                    // Simulate another writer sneaking in value 7 before restore.
                    state.relearnMinutes = 7;
                    state.learningState = 'normal';
                    return { seeded: true };
                },
            }),
            (err) => err.code === 'competing_write_detected',
        );
        // CRITICAL INVARIANT: 7 MUST NOT BE OVERWRITTEN!
        assert.equal(state.relearnMinutes, 7);
        const persisted = readJournalFile(baseOpts('competing-7').journalPath);
        assert.equal(persisted.state, 'recovery-pending');
        assert.equal(persisted.frozenValue, 7);
        // Lock remains held until operator reconciliation/retirement.
        assert.equal(fs.existsSync(baseOpts('competing-7').lockPath), true);
    }

    // 6. Stale policy ack prevents restored-verified.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60 });
        const sj = new SetupJournal(baseOpts('stale-policy'));
        await assert.rejects(
            () => sj.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                checkContinuity: async () => ({ ok: true }),
                pollIntervalMs: 5,
                seedFn: async () => {
                    state.learningState = 'normal';
                    return { seeded: true };
                },
                policyMonitor: async () => ({
                    agents: [{ agent: 'repo/strictAgent', monitoring: { enabled: true }, scanPrivateHome: false }],
                    settings: { resourceAlerts: { diskIo: { enabled: false }, diskWritten: { enabled: false }, diskFootprint: { enabled: false } } },
                    helloPolicy: { revision: 5, off: [], scanPrivateHome: [] },
                    monitorStatusPolicy: { revision: 5, ackedAt: 10, notApplied: false }, // stale ack
                    routerAudit: [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 5 }],
                }),
            }),
            (err) => err.code === 'policy_verification_failed',
        );
        assert.equal(readJournalFile(baseOpts('stale-policy').journalPath).state, 'recovery-pending');
    }

    // 7. Lost write response + browser close + driver/runner restart recovery -> restored-verified.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60, dropWriteResponse: true });
        const opts = baseOpts('lost-write');
        const sj1 = new SetupJournal(opts);
        await assert.rejects(
            () => sj1.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                seedFn: async () => ({ ok: true }),
            }),
            /lost write response/,
        );
        // Simulate driver + runner restart with fresh SetupJournal instance and non-failing sessions.
        const freshMonitor = {
            async tool(name, args) {
                if (name === 'security_monitor_settings_get') return { settings: { relearnMinutes: state.relearnMinutes } };
                if (name === 'security_monitor_settings_update') {
                    state.relearnMinutes = args.relearnMinutes;
                    return { settings: { relearnMinutes: state.relearnMinutes } };
                }
                throw new Error(`Unexpected ${name}`);
            },
        };
        const sj2 = new SetupJournal(opts);
        await assert.rejects(() => sj2.recover({ monitorSession: freshMonitor, probeSession, continuousExclusion: true }), (err) => err.code === 'recovery_pending');
        assert.equal(state.relearnMinutes, 1);
        assert.equal(fs.existsSync(opts.lockPath), true);
    }

    // 8. Lost restore response recovery -> verifies readback=60 and marks restored-verified.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60, dropRestoreResponse: true });
        const opts = baseOpts('lost-restore');
        const sj1 = new SetupJournal(opts);
        await assert.rejects(
            () => sj1.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                checkContinuity: async () => ({ ok: true }),
                pollIntervalMs: 5,
                seedFn: async () => {
                    state.learningState = 'normal';
                    return { ok: true };
                },
            }),
            /lost restore response/,
        );
        // Server actually applied relearnMinutes=60 before response dropped.
        assert.equal(state.relearnMinutes, 60);
        const sj2 = new SetupJournal(opts);
        await assert.rejects(() => sj2.recover({ monitorSession, probeSession, continuousExclusion: true }), (err) => err.code === 'recovery_pending');
        assert.equal(fs.existsSync(opts.lockPath), true);
    }

    // 9. Uncertain ownership quarantines & retires ONLY authorized disposable fixture, recording fixture-retired separately.
    {
        const { state, monitorSession, probeSession } = createSimSessions({ relearnMinutes: 60 });
        const opts = baseOpts('retire');
        const sj1 = new SetupJournal(opts);
        await assert.rejects(
            () => sj1.prepareAndSeed({
                monitorSession,
                probeSession,
                agent: 'repo/strictAgent',
                exclusivity,
                checkContinuity: async () => ({ ok: true }),
                pollIntervalMs: 5,
                seedFn: async () => {
                    state.relearnMinutes = 7;
                    state.learningState = 'normal';
                    return { ok: true };
                },
            }),
            (err) => err.code === 'competing_write_detected',
        );
        let retiredCalled = false;
        const sj2 = new SetupJournal(opts);
        await assert.rejects(() => sj2.recover({ monitorSession, probeSession, uncertainOwnership: true, retireFixtureFn: async () => { retiredCalled = true; } }), (err) => err.code === 'recovery_pending');
        assert.equal(retiredCalled, false);
        assert.equal(state.relearnMinutes, 7);
        assert.equal(fs.existsSync(opts.lockPath), true);
    }
});

test('acceptanceRunner & CLI: T6 locked by default, Marketplace Stop 409 stale_target audit, duplicate-request idempotency, and CLI dry-run', async (t) => {
    const tmpRoot = makeTempDir(t);
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'secmon-acceptance-')));
    const env = makeValidDisposableEnv(ws);

    // T6 live execution is locked by default even if dryRun=false without SECPROBE_LIVE_AUTHORIZED=1.
    const locked = checkLiveExecutionUnlock({
        env,
        fixture: makeValidFixture(ws),
        preflight: makeValidPreflight(),
        quotas: makeValidQuotas(),
    });
    assert.equal(locked.ok, false);
    assert.equal(locked.code, 'live_execution_locked');

    const dryReport = await runT6Acceptance({
        env,
        dryRun: true,
        fixture: makeValidFixture(ws),
        preflight: makeValidPreflight(),
        quotas: makeValidQuotas(),
    });
    assert.equal(dryReport.overallStatus, 'BLOCKED');
    assert.equal(dryReport.pass, false);
    assert.ok(dryReport.counts.blocked >= 1);

    const partialReport = await runT6Acceptance({
        env: { ...env, SECPROBE_LIVE_AUTHORIZED: '1' },
        dryRun: false,
        fixture: makeValidFixture(ws),
        preflight: makeValidPreflight(),
        quotas: makeValidQuotas(),
        executeLiveFn: async () => [{ id: 't6.positive_1', status: 'PASS' }],
    });
    assert.equal(partialReport.pass, false);
    assert.ok(partialReport.cases.some((item) => item.code === 'mandatory_case_missing_or_duplicate'));

    // Zero-test and blocked cases never report PASS.
    const zeroReport = buildAcceptanceReport({
        command: 't6-acceptance',
        cases: [{ id: 'zero', status: 'ZERO_TEST', detail: 'none' }],
    });
    assert.equal(zeroReport.pass, false);
    assert.equal(zeroReport.overallStatus, 'INCOMPLETE');

    // Marketplace Stop 409 stale_target audit verification.
    let stopState = null;
    const adminSession = {
        async tool(name, args) {
            if (name === 'security_monitor_finding_update' && args.action === 'stop_requested') {
                stopState = { requestId: '11111111-1111-4111-8111-111111111111', outcome: null };
                return { requestId: stopState.requestId, finding: { id: args.id, stop: stopState } };
            }
            if (name === 'security_monitor_finding_update' && args.action === 'stop_outcome') {
                stopState = { ...stopState, outcome: args.outcome, code: args.code };
                return { applied: true, finding: { id: args.id, stop: stopState } };
            }
            throw new Error(`Unexpected ${name}`);
        },
        async marketplace(body) {
            assert.equal(body.expectedInstanceId, 'old-inst');
            return { status: 409, body: { ok: false, error: 'stale_target' } };
        },
    };
    const ordinarySession = {
        async marketplace() {
            return { status: 403, body: { ok: false, error: 'forbidden' } };
        },
    };
    const staleResult = await verifyMarketplaceStopStaleTarget({
        adminSession,
        ordinarySession,
        agentRef: 'repo/plainAgent',
        findingId: 42,
        staleTarget: { container: 'c1', instanceId: 'old-inst', enableGeneration: 1 },
        inspectContainerFn: async () => ({ Id: 'new-container-id', State: { Running: true } }),
    });
    assert.equal(staleResult.ok, true);
    assert.equal(staleResult.steps.length, 4);

    // Duplicate-request idempotency check.
    const seenRequests = new Map();
    const probeSession = {
        async tool(name, args) {
            assert.equal(name, 'security_probe_run_start');
            const sig = `${args.scenarioId}:${args.presetId}`;
            if (seenRequests.has(args.requestId)) {
                const prev = seenRequests.get(args.requestId);
                if (prev.sig !== sig) return { ok: false, error: 'request_id_conflict' };
                return { ok: true, runId: prev.runId };
            }
            const runId = 'r0123456789ab';
            seenRequests.set(args.requestId, { sig, runId });
            return { ok: true, runId };
        },
    };
    const dupCheck = await verifyDuplicateRequestIdempotency({
        probeSession,
        requestId: 'req-idemp-1',
        scenarioId: 'r2-temp-exec',
        presetId: 'fast',
        modifiedPresetId: 'heavy',
    });
    assert.equal(dupCheck.ok, true);
    assert.equal(dupCheck.runId, 'r0123456789ab');

    // Verify guard report & CLI dry-run execution.
    const guardReport = runVerifyGuard({
        env,
        fixture: makeValidFixture(ws),
        preflight: makeValidPreflight(),
        quotas: makeValidQuotas(),
        dryRun: true,
    });
    assert.equal(guardReport.pass, true);
    assert.equal(guardReport.counts.skipped, 1); // A5 skipped pending fixture review

    const cliOut = execFileSync(
        process.execPath,
        [path.join(DRIVER_DIR, 'cli', 'secprobe-driver.mjs'), 't6-acceptance', '--dry-run', '--json'],
        { env: { ...process.env, ...env }, encoding: 'utf8' },
    );
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.command, 't6-acceptance');
    assert.equal(parsedCli.dryRun, true);
    assert.equal(parsedCli.overallStatus, 'BLOCKED');
    assert.equal(parsedCli.pass, false);
});
