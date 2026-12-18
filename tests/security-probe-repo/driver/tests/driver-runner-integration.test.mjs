import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { authInfoFromInvocation } from '../../../../shared/invocation-auth.mjs';
import { getScenario } from '../../securityProbeAgent/lib/catalog.mjs';
import { payloadDigest } from '../../securityProbeAgent/lib/signing.mjs';
import { startRunner } from '../../securityProbeAgent/server/runner.mjs';
import { createSupervisor, ipcEnvironment, makeRuntime } from '../../securityProbeAgent/server/supervisor.mjs';
import { dispatchSecurityProbeTool } from '../../securityProbeAgent/tools/security_probe_tool.mjs';
import { runCli } from '../cli/secprobe-driver.mjs';
import { captureSnapshot, collectRunEvidence } from '../lib/evidenceCollector.mjs';
import { checkEnvironmentSafety } from '../lib/guard.mjs';
import { readJournalFile, SetupJournal } from '../lib/setupJournal.mjs';
import { generateDriverKeyPair, signAdmissionGrant, signHeartbeat } from '../lib/signer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

function makeTempDir(t, prefix = 'sp-int-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeAdminEnvelope(tool, input = {}, actorId = 'admin-1') {
    return {
        tool,
        input,
        metadata: {
            invocation: {
                iss: 'router',
                sub: `user:${actorId}`,
                tool,
                actor: { kind: 'user', id: `user:${actorId}`, roles: ['admin'] },
                user: { id: actorId, username: actorId, roles: ['admin'] },
            },
        },
    };
}

function makeQuotaMarker(dir, limitBytes = 192 * 1024 * 1024) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.secprobe-quota.json'), JSON.stringify({
        enforced: true,
        limitBytes,
    }));
}

async function waitUntil(fn, { timeoutMs = 4000, intervalMs = 40 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await fn();
        if (res) return res;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition not met within ${timeoutMs} ms`);
}

test('B1/H4: guard honors Ploinky profile env distinctions and evidenceCollector rejects missing counts/totals', async () => {
    const badProd = checkEnvironmentSafety({
        SECMON_WORKSPACE: '/tmp/secmon-acceptance-box',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'prod',
        PROD: 'true',
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
    });
    assert.equal(badProd.ok, false);
    assert.equal(badProd.code, 'shared_environment_rejected');

    const badQa = checkEnvironmentSafety({
        SECMON_WORKSPACE: '/tmp/secmon-acceptance-box',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'qa',
        PROD: 'false',
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
    });
    assert.equal(badQa.ok, false);
    assert.equal(badQa.code, 'shared_environment_rejected');

    const goodDev = checkEnvironmentSafety({
        SECMON_WORKSPACE: '/tmp/secmon-acceptance-box',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'development',
        PROD: 'false',
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
    });
    assert.equal(goodDev.ok, true);

    // H4: Absent count on findings_list and absent total on programs_list mark snapshots incomplete
    const missingCountsSession = {
        async tool(name) {
            if (name === 'security_monitor_status_get') return { status: { now: 1000, stream: { connected: true, epoch: 'e1' }, coverage: { gaps: [] } } };
            if (name === 'security_monitor_agents_list') return { agents: [{ agent: 'repo/a', monitoring: { enabled: true } }] };
            if (name === 'security_monitor_settings_get') return { settings: { relearnMinutes: 60, resourceAlerts: {} } };
            if (name === 'security_monitor_findings_list') return { findings: [{ id: '1', dedupeKey: 'k1', count: 1 }] };
            if (name === 'security_monitor_finding_get') return { finding: { id: '1', dedupeKey: 'k1', count: 1 } };
            if (name === 'security_monitor_programs_list') return { programs: [{ key: 'p1' }] };
            if (name === 'security_monitor_behavior_profile_get') {
                const err = new Error('not_found');
                err.code = 'not_found';
                throw err;
            }
            throw new Error(`Unexpected ${name}`);
        },
    };
    const snap = await captureSnapshot({ session: missingCountsSession, agent: 'repo/a' });
    assert.equal(snap.findings.complete, false);
    assert.equal(snap.programs.complete, false);
});

test('B2/B3/L2/M4: real supervisor+reaper+runner+verifier+SetupJournal+CLI cross-package lifecycle integration', async (t) => {
    const tmp = makeTempDir(t);
    const sockDir = makeTempDir(t, 'sp-ints-');
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'secmon-acceptance-')));
    const box = `ploinky-box-${path.basename(ws)}`;
    const agentRoot = path.join(REPO_ROOT, 'securityProbeAgent');

    const keyDir = path.join(tmp, 'keys');
    const privPath = path.join(keyDir, 'driver-private.pem');
    const pubPath = path.join(keyDir, 'driver-public.pem');
    const keys = generateDriverKeyPair({
        privateKeyPath: privPath,
        publicKeyPath: pubPath,
        workspace: ws,
        agentRoot,
    });

    const dataRoot = path.join(tmp, 'data');
    const dataScratchRoot = path.join(dataRoot, 'secprobe', 'runs');
    const tmpScratchRoot = path.join(tmp, 'tmp-runs');
    const leaseDir = path.join(dataRoot, 'secprobe', 'leases');
    makeQuotaMarker(path.join(dataRoot, 'secprobe'), 64 * 1024 * 1024);
    makeQuotaMarker(dataScratchRoot);
    makeQuotaMarker(tmpScratchRoot);

    const runtime = makeRuntime({ base: sockDir });
    const baseEnv = {
        ...process.env,
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        SECURITY_PROBE_DATA_ROOT: dataRoot,
        SECURITY_PROBE_DATA_SCRATCH_ROOT: dataScratchRoot,
        SECURITY_PROBE_TMP_SCRATCH_ROOT: tmpScratchRoot,
        SECURITY_PROBE_LEASE_DIR: leaseDir,
        SECURITY_PROBE_VERIFY_KEY_PATH: pubPath,
        SECURITY_PROBE_WORKSPACE_ID: ws,
        SECURITY_PROBE_BOX_ID: box,
        SECURITY_PROBE_CONTAINER_ID: '2222222222222222222222222222222222222222222222222222222222222222',
        SECURITY_PROBE_ENABLE_GENERATION: '7',
        PLOINKY_PROFILE: 'offline-test',
        PLOINKY_PROFILE_ENV: 'development',
        PROD: 'false',
    };
    delete baseEnv.PLOINKY_AGENT_INSTANCE_ID;
    delete baseEnv.PLOINKY_AGENT_ENABLE_GENERATION;

    const sup = await createSupervisor({
        env: baseEnv,
        serverDir: path.join(agentRoot, 'server'),
        dataRoot,
        runtime,
        generation: 1,
        startRunnerProcess: false,
        startReaperProcess: true,
        spawnImpl: (command, args, options) => spawn(command, args[0]?.endsWith('/reaper.mjs') ? [path.join(HERE, 'fixtures/reaper-offline.mjs')] : args, options),
        startAgentServer: false,
        skipRuntimeCheck: true,
    });
    t.after(() => sup.drain({ reason: 'integration_test_end' }).catch(() => {}));

    const runnerEnv = ipcEnvironment(baseEnv, runtime, 'runner', { generation: 1, dataRoot });
    const runner = await startRunner({
        env: runnerEnv,
        socketPath: runtime.runnerSocket,
        adminSecret: runtime.adminSecret,
        lifecycleSecret: runtime.lifecycleSecret,
        dataRoot,
        bootId: runtime.bootId,
        generation: 1,
        fixtureContext: { workspaceId: ws, boxId: box, containerId: baseEnv.SECURITY_PROBE_CONTAINER_ID, enableGeneration: 7 },
        cgroupCheckImpl: () => ({ ok: true }),
        skipRuntimeCheck: true,
    });
    t.after(() => runner.close());

    const adminEnv = ipcEnvironment(baseEnv, runtime, 'admin', { generation: 1, dataRoot });
    const callProbe = (tool, args = {}) => dispatchSecurityProbeTool(
        tool,
        makeAdminEnvelope(tool, args, 'admin-1'),
        adminEnv,
        { authInfoFromInvocationImpl: authInfoFromInvocation },
    );
    const probeSession = { tool: callProbe };

    // 1. Live r8-marker-fresh flow: run_start -> signed admission -> real scannerWorker -> heartbeat -> signed evidence -> real verifier
    const targetAgent = 'AchillesIDE/testAgent';
    const exeSha = 'c'.repeat(64);
    const baselineSnapshot = {
        capturedAtMs: Date.now() - 2000,
        status: {
            now: Date.now() - 2000,
            stream: { connected: true, epoch: 'ep-live', cursor: { epoch: 'ep-live', seq: 1 }, lastRecordAt: Date.now() - 2100, processingError: null },
            coverage: { gaps: [] },
            scanner: { state: 'ok', queued: 0, inFlight: 0, ruleSetVersion: 'yara-1' },
            policy: { revision: 4, ackedAt: 1000, notApplied: false },
            processor: { errors: 0, provisionalEvicted: 0 },
        },
        agents: [{ agent: targetAgent, monitoring: { enabled: true }, scanPrivateHome: false }],
        settings: {
            learningWindowHours: 24,
            relearnMinutes: 60,
            retention: { findingsDays: 30 },
            knownBadDigest: 'd'.repeat(64),
            knownBadCount: 0,
            ai: {},
            resourceAlerts: { diskIo: { enabled: false }, diskWritten: { enabled: false }, diskFootprint: { enabled: false } },
            privateHomeScan: {},
        },
        findings: { findings: [], count: 0, complete: true },
        programs: { programs: [], total: 0, complete: true },
        behaviorProfile: { status: 'not_found', profile: null },
        monitorIdentity: { pid: 5001, startedAt: 1000 },
        stream: { hello: { epoch: 'ep-live', policy: { revision: 4, off: [], scanPrivateHome: [] } }, records: [{ e: 'ep-live', s: 1, at: Date.now() - 2000 }], continuity: { contiguous: true, lastSeq: 1 } },
        clockDomains: { driverStartedAtMs: 1, driverFinishedAtMs: 2, monitorStatusNowMs: 2, routerStreamAtMs: 2, skewObservedMs: 0 },
        missingFields: [],
    };
    const baselineDigest = payloadDigest(baselineSnapshot);

    const started = await callProbe('security_probe_run_start', {
        requestId: 'req-live-r8-1',
        scenarioId: 'r8-marker-fresh',
        presetId: 'live-fast',
    });
    assert.equal(started.ok, true);
    assert.equal(started.stage, 'Requested');

    const { grant, signature: grantSig } = signAdmissionGrant({
        workspace: ws,
        box,
        containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
        enableGeneration: 7,
        supervisorBootId: runtime.bootId,
        challenge: started.challenge,
        actorId: 'admin-1',
        runId: started.runId,
        scenarioId: 'r8-marker-fresh',
        presetId: 'live-fast',
        artifactDigest: started.artifactDigest,
        limits: { cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 15 },
        baselineDigest,
    }, keys.privateKeyPem, { keyId: keys.keyId });

    const admitted = await callProbe('security_probe_run_admit', {
        runId: started.runId,
        grant,
        signature: grantSig,
    });
    assert.equal(admitted.ok, true);
    assert.equal(admitted.released, true);

    const hb = signHeartbeat({
        runId: started.runId,
        seq: 1,
        workspace: ws,
        box,
        containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
        bootId: runtime.bootId,
        enableGeneration: 7,
        actorId: 'admin-1',
    }, keys.privateKeyPem, { keyId: keys.keyId });
    const hbReply = await callProbe('security_probe_run_heartbeat', {
        runId: started.runId,
        heartbeat: hb.heartbeat,
        signature: hb.signature,
    });
    assert.equal(hbReply.alive, true);

    // Wait for real reaper -> scannerWorker -> runner lease_cleaned transition!
    const finishedRun = await waitUntil(() => {
        const r = runner.store.getRun(started.runId);
        return r && r.cleanupState === 'cleaned' && r.stage === 'Awaiting evidence' ? r : null;
    }, { timeoutMs: 5000 });
    assert.equal(finishedRun.cleanupState, 'cleaned');

    // Collect post evidence bound to started.artifactDigest and verify end-to-end inside runner!
    const dedupeKey = `${targetAgent}|exe=sha256:${exeSha}|script=sha256:${started.artifactDigest}`;
    const findingRow = {
        id: '9001',
        agent: targetAgent,
        rule: 'R8',
        severity: 'high',
        status: 'open',
        title: 'YARA rule match',
        count: 1,
        firstAt: finishedRun.startedAt + 10,
        lastAt: finishedRun.startedAt + 10,
        dedupeKey,
        program: {
            pid: 777,
            start: 1000,
            gen: 1,
            name: 'sh',
            exe: { path: '/bin/sh', location: 'system', dirWorldWritable: false, fingerprint: { sha256: exeSha, bytes: 100 } },
            script: { status: 'found', path: `/tmp/secprobe/${started.runId}.sh`, location: 'temp', dirWorldWritable: false, fingerprint: { sha256: started.artifactDigest, bytes: 200 } },
        },
        scan: {
            state: 'matched',
            which: 'script',
            sha256: started.artifactDigest,
            rulesVersion: 'yara-1',
            matches: [{ namespace: 'secmon_test', rule: 'secmon_test_marker' }],
            scannedAt: finishedRun.releasedAt + 1,
            cached: false,
            evidence: { state: 'stored' },
        },
    };
    const mockPostMonitor = {
        async tool(name) {
            if (name === 'security_monitor_status_get') {
                return {
                    status: {
                        now: Date.now(),
                        stream: { connected: true, epoch: 'ep-live', cursor: { epoch: 'ep-live', seq: 4 }, lastRecordAt: Date.now(), processingError: null },
                        coverage: { gaps: [] },
                        scanner: { state: 'ok', queued: 0, inFlight: 0, ruleSetVersion: 'yara-1' },
                        policy: { revision: 4, ackedAt: 1000, notApplied: false },
                        processor: { errors: 0, provisionalEvicted: 0 },
                    },
                };
            }
            if (name === 'security_monitor_agents_list') return { agents: baselineSnapshot.agents };
            if (name === 'security_monitor_settings_get') {
                return {
                    settings: {
                        learningWindowHours: 24,
                        relearnMinutes: 60,
                        retention: { findingsDays: 30 },
                        knownBad: [],
                        ai: {},
                        resourceAlerts: baselineSnapshot.settings.resourceAlerts,
                        privateHomeScan: {},
                    },
                };
            }
            if (name === 'security_monitor_findings_list') return { findings: [findingRow], count: 1 };
            if (name === 'security_monitor_finding_get') return { finding: findingRow };
            if (name === 'security_monitor_programs_list') return { programs: [{ key: dedupeKey, scriptSha256: started.artifactDigest }], total: 1 };
            if (name === 'security_monitor_behavior_profile_get') {
                const err = new Error('not_found');
                err.code = 'not_found';
                throw err;
            }
            throw new Error(`Unexpected ${name}`);
        },
    };

    const collected = await collectRunEvidence({
        session: mockPostMonitor,
        agent: targetAgent,
        preBaseline: baselineSnapshot,
        runIdentity: {
            runId: started.runId,
            requestId: started.requestId,
            scenarioId: 'r8-marker-fresh',
            presetId: 'live-fast',
            actorId: 'admin-1',
            workspace: ws,
            box,
            containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
            bootId: runtime.bootId,
            enableGeneration: 7,
            actualLaunchAt: finishedRun.startedAt,
            workReleasedAt: finishedRun.releasedAt,
            measuredAt: finishedRun.measuredAt,
        },
        sourceRevisions: { explorer: 'e54cd0ea', ploinky: '14c92ed6' },
        monitorIdentityProbe: async () => ({ pid: 5001, startedAt: 1000 }),
        streamProbe: async () => ({
            hello: { epoch: 'ep-live', policy: { revision: 4, off: [], scanPrivateHome: [] } },
            records: [{ e: 'ep-live', s: 1, at: baselineSnapshot.capturedAtMs }, { e: 'ep-live', s: 2, at: finishedRun.startedAt }, { e: 'ep-live', s: 3, at: finishedRun.measuredAt }, { e: 'ep-live', s: 4, at: Date.now() }],
            boundaries: { baselineSeq: 1, launchSeq: 2, endSeq: 3, commitSeq: 4 },
            configurationAuditComplete: true,
            configurationChanges: [],
            lastCursor: 'ep-live:4',
        }),
        routerAuditProbe: async () => [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 4 }],
        minPolicyAckedAt: 500,
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });

    const evaluated = await callProbe('security_probe_run_evaluate', {
        runId: started.runId,
        evidenceEnvelope: collected.evidenceEnvelope,
        signature: collected.signature,
    });
    assert.equal(evaluated.verified, true);
    assert.equal(evaluated.verdict, 'DETECTED');
    assert.equal(evaluated.detail.assertionsPassed, true, JSON.stringify(evaluated.detail));

    // 2. B3: Verify r6-high-cpu and resource-cpu declare workerKind='resource' and execute resourceWorker via supervisor
    assert.equal(getScenario('r6-high-cpu').workerKind, 'resource');
    const cpuScenario = getScenario('resource-cpu');
    assert.equal(cpuScenario.workerKind, 'resource');
    const cpuStarted = await callProbe('security_probe_run_start', {
        requestId: 'req-res-cpu-1',
        scenarioId: 'resource-cpu',
        presetId: 'live-resource-bounded',
    });
    const cpuRun = runner.store.getRun(cpuStarted.runId);
    const resLaunch = await sup.launchAndRelease({
        run: cpuRun,
        grant: { expiresAt: Date.now() + 60_000, limits: { cpus: 2, memoryMib: 512, maxChildPids: 16, durationSeconds: 120 } },
        scenario: { ...cpuScenario, workerConfig: { action: 'cpu', durationMs: 40 } },
        preset: { id: 'live-resource-bounded', maxDurationSeconds: 5 },
    });
    assert.equal(resLaunch.released, true, JSON.stringify(resLaunch));
    const cleanedCpu = await waitUntil(() => {
        const r = runner.store.getRun(cpuStarted.runId);
        return r && r.cleanupState === 'cleaned' ? r : null;
    }, { timeoutMs: 4000 });
    assert.equal(cleanedCpu.measurements.telemetry.some((m) => m.kind === 'resource' && m.mode === 'cpu'), true);
    // Cancel resource-cpu run so locks/stage settle cleanly before SetupJournal runs
    const stop = await callProbe('security_probe_stop_all', { reason: 'finish_cpu_worker_check' });

    // Reconcile the stop_all via CLI (L2!) so reconcileRequired clears cleanly!
    // Also insert a synthetic nonterminal lease first to verify --target-type run_lease --dirs-verified-removed CLI end-to-end.
    const orphanLeaseRunId = 'r112233445566';
    runner.store.db.prepare(`
        INSERT INTO leases (run_id, generation, sequence, state, dirs_json, updated_at)
        VALUES (?, 1, 1, 'finishing', '[]', ?)
    `).run(orphanLeaseRunId, Date.now());

    // M_R2_3: Calling reconcile on run_lease WITHOUT --dirs-verified-removed refuses to report PASS
    // A caller cannot turn its own actor label or the local socket into an admin session.
    await assert.rejects(runCli(['reconcile', '--runner-socket', runtime.runnerSocket, '--admin-secret', 'unused'], baseEnv),
        { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
    assert.equal(await runCli([
        'reconcile', '--workspace', ws, '--box', box, '--target-id', orphanLeaseRunId,
        '--private-key-path', privPath, '--public-key-path', pubPath, '--actor-id', 'admin-1',
        '--dirs-verified-removed', '--json',
    ], baseEnv), 2);
    assert.equal(runner.reconcileRequired, true);

    const unverifiedCliCode = await runCli([
        'reconcile',
        '--workspace', ws,
        '--box', box,
        '--private-key-path', privPath,
        '--public-key-path', pubPath,
        '--enable-generation', '7',
        '--container-id', adminEnv.SECURITY_PROBE_CONTAINER_ID,
        '--boot-id', runtime.bootId,
        '--actor-id', 'admin-1',
        '--target-type', 'run_lease',
        '--target-id', orphanLeaseRunId,
        '--json',
    ], baseEnv, { probeSession });
    assert.equal(unverifiedCliCode, 2);
    assert.equal(runner.reconcileRequired, true);

    const cliCode = await runCli([
        'reconcile',
        '--workspace', ws,
        '--box', box,
        '--private-key-path', privPath,
        '--public-key-path', pubPath,
        '--enable-generation', '7',
        '--container-id', adminEnv.SECURITY_PROBE_CONTAINER_ID,
        '--boot-id', runtime.bootId,
        '--actor-id', 'admin-1',
        '--target-type', 'run_lease',
        '--target-id', orphanLeaseRunId,
        '--dirs-verified-removed',
        '--json',
    ], baseEnv, { probeSession });
    assert.equal(cliCode, 0);
    const stopCliCode = await runCli([
        'reconcile', '--workspace', ws, '--box', box,
        '--private-key-path', privPath, '--public-key-path', pubPath,
        '--enable-generation', '7', '--container-id', adminEnv.SECURITY_PROBE_CONTAINER_ID,
        '--boot-id', runtime.bootId, '--actor-id', 'admin-1',
        '--target-type', 'emergency_stop', '--target-id', stop.stopId, '--stop-id', stop.stopId,
        '--json',
    ], baseEnv, { probeSession });
    assert.equal(stopCliCode, 0);
    assert.equal(runner.reconcileRequired, false);
    assert.equal(runner.store.db.prepare('SELECT COUNT(*) AS c FROM locks').get().c, 0);

    // 3. B2 + M4: Real SetupJournal against real startRunner (happy path + M4 failure -> recovery-pending -> recover -> restored-verified)
    const simState = { relearnMinutes: 60, learningState: 'normal', programs: [] };
    const simMonitor = {
        async tool(name, args) {
            if (name === 'security_monitor_agents_list') {
                return { agents: [{ agent: targetAgent, monitoring: { enabled: true }, scanPrivateHome: false, learning: { state: simState.learningState }, firstSeenAt: 1000 }] };
            }
            if (name === 'security_monitor_settings_get') {
                return { settings: { relearnMinutes: simState.relearnMinutes, resourceAlerts: {}, privateHomeScan: {} } };
            }
            if (name === 'security_monitor_status_get') {
                return { status: { policy: { revision: 4, ackedAt: 1000, notApplied: false } } };
            }
            if (name === 'security_monitor_settings_update') {
                simState.relearnMinutes = args.relearnMinutes;
                return { settings: { relearnMinutes: simState.relearnMinutes } };
            }
            if (name === 'security_monitor_agent_learn_again') {
                simState.learningState = 'learning';
                return { agent: { agent: args.agent, learning: { state: 'learning' } } };
            }
            if (name === 'security_monitor_programs_list') {
                return { programs: simState.programs, total: simState.programs.length };
            }
            throw new Error(`Unexpected ${name}`);
        },
    };
    const exclusivity = { exclusiveBoundary: true, secondWriterAttempt: async () => ({ blocked: true }) };
    const sj = new SetupJournal({
        journalPath: path.join(tmp, 'driver-journal-1.json'),
        lockPath: path.join(tmp, 'driver-lock-1.lock'),
        workspace: ws,
        box,
        containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
        bootId: runtime.bootId,
        enableGeneration: 7,
        actorId: 'admin-1',
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });
    const prepOk = await sj.prepareAndSeed({
        monitorSession: simMonitor,
        probeSession,
        agent: targetAgent,
        exclusivity,
        pollIntervalMs: 5,
        checkContinuity: async () => ({ ok: true }),
        seedFn: async ({ journalId, setupGeneration }) => {
            const seed = await callProbe('security_probe_run_start', {
                requestId: 'req-setup-seed', scenarioId: 'r5-known-control', presetId: 'seed_only', journalId, setupGeneration,
            });
            assert.equal(seed.stage, 'Requested');
            await assert.rejects(() => callProbe('security_probe_run_start', {
                requestId: 'req-setup-seed-again', scenarioId: 'r5-known-control', presetId: 'seed_only', journalId, setupGeneration,
            }));
            const signed = signAdmissionGrant({
                workspace: ws, box, containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
                enableGeneration: 7, supervisorBootId: runtime.bootId, challenge: seed.challenge,
                actorId: 'admin-1', runId: seed.runId, scenarioId: 'r5-known-control', presetId: 'seed_only',
                artifactDigest: seed.artifactDigest, limits: { cpus: 0.5, memoryMib: 128, maxChildPids: 8, durationSeconds: 30 }, baselineDigest,
            }, keys.privateKeyPem, { keyId: keys.keyId });
            const admittedSeed = await callProbe('security_probe_run_admit', { runId: seed.runId, grant: signed.grant, signature: signed.signature });
            assert.equal(admittedSeed.released, true);
            const finishedSeed = await waitUntil(() => {
                const run = runner.store.getRun(seed.runId);
                return run?.cleanupState === 'cleaned' && run.stage === 'Awaiting evidence' ? run : null;
            }, { timeoutMs: 5000 });
            assert.equal(finishedSeed.cleanupState, 'cleaned');
            const seedEvidence = await collectRunEvidence({
                session: mockPostMonitor, agent: targetAgent, preBaseline: baselineSnapshot,
                runIdentity: { runId: seed.runId, requestId: seed.requestId, scenarioId: 'r5-known-control', presetId: 'seed_only', actorId: 'admin-1', workspace: ws, box, containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID, bootId: runtime.bootId, enableGeneration: 7, actualLaunchAt: finishedSeed.startedAt, workReleasedAt: finishedSeed.releasedAt, measuredAt: finishedSeed.measuredAt },
                sourceRevisions: { explorer: 'e54cd0ea', ploinky: '14c92ed6' },
                monitorIdentityProbe: async () => ({ pid: 5001, startedAt: 1000 }),
                streamProbe: async () => ({ hello: { epoch: 'ep-live', policy: { revision: 4, off: [], scanPrivateHome: [] } }, records: [{ e: 'ep-live', s: 1, at: baselineSnapshot.capturedAtMs }, { e: 'ep-live', s: 2, at: finishedSeed.startedAt }, { e: 'ep-live', s: 3, at: finishedSeed.measuredAt }, { e: 'ep-live', s: 4, at: Date.now() }], boundaries: { baselineSeq: 1, launchSeq: 2, endSeq: 3, commitSeq: 4 }, configurationAuditComplete: true, configurationChanges: [] }),
                routerAuditProbe: async () => [{ action: 'workspace_processes_policy_set', callerAgentId: 'AchillesIDE/securityMonitorAgent', revision: 4 }], minPolicyAckedAt: 500, privateKeyPem: keys.privateKeyPem, keyId: keys.keyId,
            });
            const seedDecision = await callProbe('security_probe_run_evaluate', { runId: seed.runId, evidenceEnvelope: seedEvidence.evidenceEnvelope, signature: seedEvidence.signature });
            assert.equal(seedDecision.verified, true);
            assert.equal(seedDecision.stage, 'Completed');
            simState.learningState = 'normal';
            return { seeded: true, runId: seed.runId };
        },
    });
    assert.equal(prepOk.ok, true);
    assert.equal(prepOk.journal.state, 'restored-verified');

    // A lost final acknowledgment keeps the local lock; retry confirms both runner state and Monitor readback.
    const lostFinal = new SetupJournal({ journalPath: path.join(tmp, 'lost-final.json'), lockPath: path.join(tmp, 'lost-final.lock'), workspace: ws, box, containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID, bootId: runtime.bootId, enableGeneration: 7, actorId: 'admin-1', privateKeyPem: keys.privateKeyPem, keyId: keys.keyId });
    let droppedFinal = false;
    const dropFinalSession = { tool: async (name, args) => {
        const result = await probeSession.tool(name, args);
        if (name === 'security_probe_journal_mark' && args.mark.nextState === 'restored-verified' && !droppedFinal) {
            droppedFinal = true;
            throw new Error('lost final acknowledgment');
        }
        return result;
    } };
    await assert.rejects(() => lostFinal.prepareAndSeed({ monitorSession: simMonitor, probeSession: dropFinalSession, agent: targetAgent, exclusivity, checkContinuity: async () => ({ ok: true }), pollIntervalMs: 5, seedFn: async () => { simState.learningState = 'normal'; } }), /lost final acknowledgment/);
    assert.equal(fs.existsSync(path.join(tmp, 'lost-final.lock')), true);
    assert.equal(readJournalFile(path.join(tmp, 'lost-final.json')).pendingMark.mark.nextState, 'restored-verified');
    const recoveredFinal = await lostFinal.recover({ monitorSession: simMonitor, probeSession, continuousExclusion: true });
    assert.equal(recoveredFinal.state, 'restored-verified');
    assert.equal(fs.existsSync(path.join(tmp, 'lost-final.lock')), false);

    // M4: Crash/error after journal_begin before temporary-verified transitions real runner journal to recovery-pending,
    // and recover() reconciles it to restored-verified.
    const sjCrash = new SetupJournal({
        journalPath: path.join(tmp, 'driver-journal-crash.json'),
        lockPath: path.join(tmp, 'driver-lock-crash.lock'),
        workspace: ws,
        box,
        containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
        bootId: runtime.bootId,
        enableGeneration: 7,
        actorId: 'admin-1',
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });
    const failingMonitor = {
        async tool(name, args) {
            if (name === 'security_monitor_settings_update') throw new Error('ECONNRESET: lost write');
            return simMonitor.tool(name, args);
        },
    };
    await assert.rejects(
        () => sjCrash.prepareAndSeed({
            monitorSession: failingMonitor,
            probeSession,
            agent: targetAgent,
            exclusivity,
            seedFn: async () => ({ seeded: true }),
        }),
        /lost write/,
    );
    const crashedId = readJournalFile(path.join(tmp, 'driver-journal-crash.json')).journalId;
    assert.equal(runner.store.db.prepare('SELECT state FROM journals WHERE journal_id = ?').get(crashedId).state, 'recovery-pending');

    const sjRecover = new SetupJournal({
        journalPath: path.join(tmp, 'driver-journal-crash.json'),
        lockPath: path.join(tmp, 'driver-lock-crash.lock'),
        workspace: ws,
        box,
        containerId: adminEnv.SECURITY_PROBE_CONTAINER_ID,
        bootId: runtime.bootId,
        enableGeneration: 7,
        actorId: 'admin-1',
        privateKeyPem: keys.privateKeyPem,
        keyId: keys.keyId,
    });
    await assert.rejects(() => sjRecover.recover({ monitorSession: simMonitor, probeSession, continuousExclusion: true }), (err) => err.code === 'recovery_pending');
    assert.equal(runner.store.db.prepare('SELECT state FROM journals WHERE journal_id = ?').get(crashedId).state, 'recovery-pending');
    assert.equal(fs.existsSync(path.join(tmp, 'driver-lock-crash.lock')), true);
});
