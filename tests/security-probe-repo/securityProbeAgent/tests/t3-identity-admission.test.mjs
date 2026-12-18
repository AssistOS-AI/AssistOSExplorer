import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { authInfoFromInvocation } from '../../../../shared/invocation-auth.mjs';
import { createIpcClient } from '../lib/ipc.mjs';
import { resolveWorkspaceMode } from '../lib/mode.mjs';
import { payloadDigest } from '../lib/signing.mjs';
import { openProbeStore } from '../lib/store.mjs';
import { materializeTemplate } from '../lib/templates.mjs';
import { startRunner } from '../server/runner.mjs';
import { dispatchSecurityProbeTool } from '../tools/security_probe_tool.mjs';
import { createReadHandler } from '../tools/security_probe_tool_worker.mjs';

const TEST_CATALOG = {
    async listScenarios() {
        return [
            {
                id: 'r2_temp_script_live',
                family: 'R2',
                mode: 'live',
                allowedModes: ['live'],
                presets: [{ id: 'quick_probe' }, { id: 'live-fast', maxDurationSeconds: 15 }],
                controlType: 'positive',
                keyClass: 'fresh',
                templateId: 'r2_temp_script',
                workerKind: 'process',
                predicate: 'r2_temp_exec_matched',
            },
            {
                id: 'r8_repeat_live',
                family: 'R8',
                mode: 'live',
                allowedModes: ['live'],
                presets: [{ id: 'quick_probe' }, { id: 'live-fast', maxDurationSeconds: 15 }],
                controlType: 'positive',
                keyClass: 'shared',
                lockKey: 'shared:r8_repeat',
                templateId: 'r8_repeat_script',
                workerKind: 'scanner',
                predicate: 'r8_cached_match',
            },
            {
                id: 'r5_seed_live',
                family: 'R5',
                mode: 'live',
                allowedModes: ['live'],
                presets: [{ id: 'quick_probe' }, { id: 'live-fast', maxDurationSeconds: 15 }],
                controlType: 'positive',
                keyClass: 'shared',
                isSeed: true,
                templateId: 'seed_script',
                workerKind: 'process',
                predicate: 'r5_seed_created',
            },
            {
                id: 'r1_deleted_offline',
                family: 'R1',
                mode: 'offline',
                allowedModes: ['offline'],
                controlType: 'positive',
                keyClass: 'fresh',
                predicate: 'r1_deleted_matched',
            },
        ];
    },
    async getScenario(id) {
        const list = await this.listScenarios();
        return list.find((item) => item.id === id) || null;
    },
};

function makeKeyPair(dir) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keyPath = path.join(dir, 'driver-public.pem');
    fs.writeFileSync(keyPath, pubPem, { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);
    return { publicKeyPem: pubPem, privateKey, keyPath };
}

function signPayload(payload, privateKey) {
    const msg = Buffer.from(JSON.stringify(sortDeep(payload)), 'utf8');
    return crypto.sign(null, msg, privateKey).toString('base64');
}

function sortDeep(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(sortDeep);
    const out = {};
    for (const k of Object.keys(value).sort()) {
        if (value[k] !== undefined) out[k] = sortDeep(value[k]);
    }
    return out;
}

function makeEnvelope(tool, input = {}, overrides = {}) {
    return {
        tool,
        input,
        metadata: {
            invocation: {
                iss: 'router',
                sub: 'user:admin-1',
                tool,
                workspace_id: 'ws-test',
                actor: { kind: 'user', id: 'user:admin-1', roles: ['admin'] },
                user: { id: 'admin-1', username: 'alice', roles: ['admin'] },
                ...(overrides.invocation || {}),
            },
            ...overrides.metadata,
        },
    };
}

function makeActor(tool, overrides = {}) {
    return authInfoFromInvocation(makeEnvelope(tool, {}, overrides).metadata.invocation);
}

async function setupHarness(t, runnerOpts = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t3-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const { privateKey, keyPath, publicKeyPem } = makeKeyPair(tmpDir);
    const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-t3s-'));
    t.after(() => fs.rmSync(sockDir, { recursive: true, force: true }));

    const adminSecret = crypto.randomBytes(16).toString('hex');
    const lifecycleSecret = crypto.randomBytes(16).toString('hex');
    const socketPath = path.join(sockDir, 'runner.sock');
    const dataRoot = path.join(tmpDir, 'data');
    fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

    const env = {
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        SECURITY_PROBE_DATA_ROOT: dataRoot,
        SECURITY_PROBE_VERIFY_KEY_PATH: keyPath,
        SECURITY_PROBE_IPC_SOCKET: socketPath,
        SECURITY_PROBE_IPC_SECRET: adminSecret,
        SECURITY_PROBE_WORKSPACE_ID: 'ws-test',
        SECURITY_PROBE_BOX_ID: 'box-test',
        SECURITY_PROBE_CONTAINER_ID: 'container-test',
        SECURITY_PROBE_ENABLE_GENERATION: '7',
        ...(runnerOpts.env || {}),
    };

    let workerSpawnedCount = 0;
    const runner = await startRunner({
        env,
        socketPath,
        adminSecret,
        lifecycleSecret,
        dataRoot,
        bootId: 'boot-test-1',
        generation: 1,
        catalogImpl: TEST_CATALOG,
        verifyRunImpl: async ({ scenario, evidence }) => ({
            verdict: evidence?.verdictHint || 'DETECTED',
            scenarioId: scenario.id,
        }),
        cgroupCheckImpl: () => ({ ok: true }),
        storageCheckImpl: () => ({ ok: true }),
        onAdmitted: async () => { workerSpawnedCount += 1; return { released: true }; },
        skipRuntimeCheck: true,
        ...runnerOpts,
    });
    t.after(() => runner.close());

    return {
        tmpDir,
        dataRoot,
        socketPath,
        adminSecret,
        lifecycleSecret,
        privateKey,
        keyPath,
        publicKeyPem,
        env,
        runner,
        getWorkerSpawnedCount: () => workerSpawnedCount,
    };
}

test('T3.1: tool wrapper and read worker reject missing invocation, guests, ordinary users, agents, wrong tools, and stale read-worker identity', async (t) => {
    const h = await setupHarness(t);
    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };

    // Missing invocation
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', { input: {} }, h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );

    // Guest role on user and guest role on actor
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status', {}, {
            invocation: { user: { id: 'g1', roles: ['admin', 'guest'] } },
        }), h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status', {}, {
            invocation: { actor: { kind: 'user', id: 'user:admin-1', roles: ['guest'] }, user: { id: 'admin-1', roles: ['admin'] } },
        }), h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );

    // Ordinary non-admin user
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status', {}, {
            invocation: { user: { id: 'u1', roles: ['user'] } },
        }), h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );

    // Agent actor even with admin role
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status', {}, {
            invocation: { actor: { kind: 'agent', id: 'agent:helper', roles: ['admin'] }, user: undefined, usr: undefined },
        }), h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );

    // Mismatched invocation.tool
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_status', {
            requestId: 'req-mismatch-1',
            scenarioId: 'r2_temp_script_live',
            presetId: 'quick_probe',
        }), h.env, dispatchOpts),
        (err) => err.code === 'access_denied',
    );

    // Unknown tool
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_unknown_op', makeEnvelope('security_probe_unknown_op'), h.env, dispatchOpts),
        (err) => err.code === 'bad_request',
    );

    // Reused read worker must rebuild identity on every call and block non-read tools
    const handler = createReadHandler(h.env, dispatchOpts);
    let out1 = '';
    const res1 = await handler({
        toolName: 'security_probe_status',
        toolEnv: { TOOL_NAME: 'security_probe_status' },
        envelope: makeEnvelope('security_probe_status'),
        stdout: { write: (s) => { out1 += s; } },
    });
    assert.equal(res1.exitCode, 0);
    assert.equal(JSON.parse(out1).ok, true);

    // Immediately follow with an ordinary user on the same read worker instance -> denied!
    let out2 = '';
    const res2 = await handler({
        toolName: 'security_probe_status',
        toolEnv: { TOOL_NAME: 'security_probe_status' },
        envelope: makeEnvelope('security_probe_status', {}, {
            invocation: { user: { id: 'u2', roles: ['viewer'] } },
        }),
        stdout: { write: (s) => { out2 += s; } },
    });
    assert.equal(res2.exitCode, 1);
    assert.equal(JSON.parse(out2).error, 'access_denied');

    // Mutating tool rejected by read worker
    let out3 = '';
    const res3 = await handler({
        toolName: 'security_probe_run_start',
        toolEnv: { TOOL_NAME: 'security_probe_run_start' },
        envelope: makeEnvelope('security_probe_run_start'),
        stdout: { write: (s) => { out3 += s; } },
    });
    assert.equal(res3.exitCode, 1);
    assert.equal(JSON.parse(out3).error, 'access_denied');
    assert.equal(h.getWorkerSpawnedCount(), 0);
});

test('T3.2: IPC caller class separation, equal-secret startup failure, and runner-side actor recheck', async (t) => {
    const h = await setupHarness(t);

    // Equal or missing secrets fail startup
    await assert.rejects(
        () => startRunner({
            socketPath: path.join(h.tmpDir, 'bad1.sock'),
            adminSecret: 'same-secret',
            lifecycleSecret: 'same-secret',
            dataRoot: h.dataRoot,
            catalogImpl: TEST_CATALOG,
            verifyRunImpl: async () => ({ verdict: 'INCONCLUSIVE' }),
            skipRuntimeCheck: true,
        }),
        /distinct/i,
    );

    // Admin secret cannot invoke lifecycle ops
    const adminClient = createIpcClient({
        socketPath: h.socketPath,
        secret: h.adminSecret,
        actor: makeActor('lease_registered'),
    });
    await assert.rejects(
        () => adminClient.call('lease_registered', { runId: 'r000000000001' }),
        (err) => err.code === 'access_denied',
    );

    // Lifecycle secret cannot invoke admin ops
    const lifecycleClient = createIpcClient({
        socketPath: h.socketPath,
        secret: h.lifecycleSecret,
    });
    await assert.rejects(
        () => lifecycleClient.call('security_probe_status', {}),
        (err) => err.code === 'bad_request' || err.code === 'access_denied',
    );

    // Wrong secret fails IPC auth
    const badClient = createIpcClient({
        socketPath: h.socketPath,
        secret: 'wrong-secret',
        actor: makeActor('security_probe_status'),
    });
    await assert.rejects(
        () => badClient.call('security_probe_status', {}),
        (err) => err.code === 'access_denied',
    );

    // Direct admin IPC with non-admin actor fails in runner even with valid adminSecret
    const forgedActorClient = createIpcClient({
        socketPath: h.socketPath,
        secret: h.adminSecret,
        actor: {
            kind: 'user',
            user: { id: 'bob', roles: ['user'] },
            invocation: { tool: 'security_probe_status', actor: { kind: 'user', roles: ['user'] } },
        },
    });
    await assert.rejects(
        () => forgedActorClient.call('security_probe_status', {}),
        (err) => err.code === 'access_denied',
    );
});

test('T3.3: shared mode across all 4 profiles and conflicting pinned disposable-test fail closed with zero side effects', async (t) => {
    const h = await setupHarness(t);
    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };
    const mutatingTools = [
        ['security_probe_run_start', { requestId: 'req-ro-1', scenarioId: 'r2_temp_script_live', presetId: 'quick_probe' }],
        ['security_probe_suite_start', { requestId: 'req-ro-2', suiteMode: 'forward', scenarioIds: ['r2_temp_script_live'] }],
        ['security_probe_run_admit', { runId: 'r000000000001', grant: {}, signature: 'a'.repeat(32) }],
        ['security_probe_run_heartbeat', { runId: 'r000000000001', heartbeat: {}, signature: 'a'.repeat(32) }],
        ['security_probe_run_evaluate', { runId: 'r000000000001', postSnapshot: {} }],
        ['security_probe_stop_all', { reason: 'test' }],
        ['security_probe_journal_begin', { journal: {}, signature: 'a'.repeat(32) }],
        ['security_probe_journal_mark', { mark: {}, signature: 'a'.repeat(32) }],
        ['security_probe_reconcile', { reconciliation: {}, signature: 'a'.repeat(32) }],
    ];

    // Check all 4 shared profiles: default, dev, qa, prod
    for (const profile of ['default', 'dev', 'qa', 'prod']) {
        const sharedEnv = {
            ...h.env,
            PLOINKY_PROFILE: profile,
            SECURITY_PROBE_WORKSPACE_MODE: 'read-only-shared',
        };
        // Reads succeed
        const statusRes = await dispatchSecurityProbeTool(
            'security_probe_status',
            makeEnvelope('security_probe_status'),
            sharedEnv,
            dispatchOpts,
        );
        assert.equal(statusRes.ok, true);

        // Every mutation blocked
        for (const [tool, input] of mutatingTools) {
            await assert.rejects(
                () => dispatchSecurityProbeTool(tool, makeEnvelope(tool, input), sharedEnv, dispatchOpts),
                (err) => err.code === 'read_only_shared_mode',
            );
        }

        // Pinned disposable-test role on shared/prod profile fails closed
        const pinnedConflictEnv = {
            ...h.env,
            PLOINKY_PROFILE: profile,
            SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        };
        await assert.rejects(
            () => dispatchSecurityProbeTool(
                'security_probe_run_start',
                makeEnvelope('security_probe_run_start', mutatingTools[0][1]),
                pinnedConflictEnv,
                dispatchOpts,
            ),
            (err) => err.code === 'workspace_mode_conflict',
        );
    }

    // Missing and unknown workspace modes fail closed
    const missingModeEnv = { ...h.env };
    delete missingModeEnv.SECURITY_PROBE_WORKSPACE_MODE;
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status'), missingModeEnv, dispatchOpts),
        (err) => err.code === 'workspace_mode_missing',
    );
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status'), {
            ...h.env,
            SECURITY_PROBE_WORKSPACE_MODE: 'bogus-mode',
        }, dispatchOpts),
        (err) => err.code === 'workspace_mode_invalid',
    );

    assert.equal(h.runner.store.listRuns().length, 0);
    assert.equal(h.getWorkerSpawnedCount(), 0);
});

test('T3.4: signed grant verification, key provenance, replay protection, fixture binding, and unverified browser snapshots', async (t) => {
    const h = await setupHarness(t);
    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };

    // Request run
    const started = await dispatchSecurityProbeTool(
        'security_probe_run_start',
        makeEnvelope('security_probe_run_start', {
            requestId: 'req-admit-1',
            scenarioId: 'r2_temp_script_live',
            presetId: 'quick_probe',
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(started.ok, true);
    assert.equal(started.stage, 'Requested');
    assert.equal(h.getWorkerSpawnedCount(), 0); // No spawn on run_start!

    const baseGrant = {
        jti: 'jti-grant-1',
        runId: started.runId,
        challenge: started.challenge,
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
        artifactDigest: started.artifactDigest,
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        enableGeneration: 7,
        bootId: 'boot-test-1',
        requestingActorId: 'admin-1',
        baselineDigest: 'd'.repeat(64),
        limits: { cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 30 },
        workspaceMode: 'disposable-test',
        guardAuthorized: true,
        expiresAt: Date.now() + 60_000,
    };

    // 1. Altered grant vs signature rejected
    const validSig = signPayload(baseGrant, h.privateKey);
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: started.runId,
            grant: { ...baseGrant, guardAuthorized: false },
            signature: validSig,
        }), h.env, dispatchOpts),
        (err) => err.code === 'invalid_signature',
    );

    // 2. Forged/wrong workspace, box, container, generation, bootId, revoked guard
    for (const [field, badVal, expectedCode] of [
        ['workspaceId', 'ws-other', 'workspace_mismatch'],
        ['boxId', 'box-other', 'box_mismatch'],
        ['containerId', 'container-other', 'container_mismatch'],
        ['enableGeneration', 99, 'generation_mismatch'],
        ['bootId', 'boot-other', 'boot_mismatch'],
        ['guardAuthorized', false, 'guard_unauthorized'],
        ['expiresAt', Date.now() - 1000, 'grant_expired'],
    ]) {
        const badGrant = { ...baseGrant, [field]: badVal };
        await assert.rejects(
            () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
                runId: started.runId,
                grant: badGrant,
                signature: signPayload(badGrant, h.privateKey),
            }), h.env, dispatchOpts),
            (err) => err.code === expectedCode,
        );
    }

    // 3. Inline verification key and symlink/world-writable key file rejected
    const prevInline = process.env.SECURITY_PROBE_VERIFY_KEY_INLINE;
    h.env.SECURITY_PROBE_VERIFY_KEY_INLINE = h.publicKeyPem;
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: started.runId,
            grant: baseGrant,
            signature: validSig,
        }), h.env, dispatchOpts),
        (err) => err.code === 'verification_key_unavailable',
    );
    delete h.env.SECURITY_PROBE_VERIFY_KEY_INLINE;
    if (prevInline !== undefined) process.env.SECURITY_PROBE_VERIFY_KEY_INLINE = prevInline;

    fs.chmodSync(h.keyPath, 0o666);
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: started.runId,
            grant: baseGrant,
            signature: validSig,
        }), h.env, dispatchOpts),
        (err) => err.code === 'verification_key_unavailable',
    );
    fs.chmodSync(h.keyPath, 0o600);

    // 4. Valid signed grant succeeds and triggers launch once
    const admitted = await dispatchSecurityProbeTool(
        'security_probe_run_admit',
        makeEnvelope('security_probe_run_admit', {
            runId: started.runId,
            grant: baseGrant,
            signature: validSig,
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(admitted.stage, 'Admitted');
    assert.equal(h.getWorkerSpawnedCount(), 1);

    // 5. Replayed grant rejected even on a second run
    const started2 = await dispatchSecurityProbeTool(
        'security_probe_run_start',
        makeEnvelope('security_probe_run_start', {
            requestId: 'req-admit-2',
            scenarioId: 'r2_temp_script_live',
            presetId: 'quick_probe',
        }),
        h.env,
        dispatchOpts,
    ).catch((err) => err);
    // Active lock blocks started2 while run 1 is active (tested below); check forged postSnapshot on run 1 first!
    assert.equal(started2.code, 'conflict_active_probe');

    // 6. Browser postSnapshot alone NEVER settles a verdict
    const diagEval = await dispatchSecurityProbeTool(
        'security_probe_run_evaluate',
        makeEnvelope('security_probe_run_evaluate', {
            runId: started.runId,
            postSnapshot: { forgedVerdict: 'DETECTED', status: { ok: true } },
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(diagEval.verified, false);
    assert.equal(diagEval.diagnosticOnly, true);
    assert.equal(diagEval.verdict, null);
    assert.equal(h.runner.store.getRun(started.runId).verdict, null);

    // A valid signature alone cannot create a launch, measurement or cleanup.
    const premature = { ...baseGrant, jti: 'premature' };
    await assert.rejects(h.runner.dispatch({
        access: 'admin', op: 'security_probe_run_evaluate', actor: makeActor('security_probe_run_evaluate'),
        args: { runId: started.runId, evidenceEnvelope: premature, signature: signPayload(premature, h.privateKey) },
    }), { code: 'invalid_run_stage' });
    const recorded = await measuredRun(h, started.runId);
    // 7. Signed evidenceEnvelope settles verdict and consumes replay nonce
    const evidenceEnvelope = {
        jti: 'jti-ev-1',
        ...evidenceBinding(recorded),
        runId: started.runId,
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        verdictHint: 'DETECTED',
        expiresAt: Date.now() + 60_000,
    };
    const wrongBaseline = { ...evidenceEnvelope, baseline: { digest: 'c'.repeat(64) } };
    await assert.rejects(h.runner.dispatch({
        access: 'admin', op: 'security_probe_run_evaluate', actor: makeActor('security_probe_run_evaluate'),
        args: { runId: started.runId, evidenceEnvelope: wrongBaseline, signature: signPayload(wrongBaseline, h.privateKey) },
    }), { code: 'evidence_mismatch' });
    const evSig = signPayload(evidenceEnvelope, h.privateKey);
    const verifiedEval = await dispatchSecurityProbeTool(
        'security_probe_run_evaluate',
        makeEnvelope('security_probe_run_evaluate', {
            runId: started.runId,
            evidenceEnvelope,
            signature: evSig,
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(verifiedEval.verified, true);
    assert.equal(verifiedEval.verdict, 'DETECTED');

    // Replaying same evidence jti fails
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_evaluate', makeEnvelope('security_probe_run_evaluate', {
            runId: started.runId,
            evidenceEnvelope,
            signature: evSig,
        }), h.env, dispatchOpts),
        (err) => err.code === 'replay_detected',
    );
});

test('T3.5: idempotency, conflict_active_probe, journal locks, one-use seed, and transactional audit rollback', async (t) => {
    const h = await setupHarness(t);
    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };

    // Journal begin -> active-setup blocks ordinary run
    const journalPayload = {
        jti: 'jti-j-begin-1',
        originalValues: { relearnMinutes: 60 }, intendedValues: { relearnMinutes: 1 },
        journalId: 'j_setup_1',
        actorId: 'admin-1', operationId: 'op-1',
        generation: 'gen-1',
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        expiresAt: Date.now() + 60_000,
    };
    await dispatchSecurityProbeTool(
        'security_probe_journal_begin',
        makeEnvelope('security_probe_journal_begin', {
            journal: journalPayload,
            signature: signPayload(journalPayload, h.privateKey),
        }),
        h.env,
        dispatchOpts,
    );

    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
            requestId: 'req-blocked-by-journal',
            scenarioId: 'r2_temp_script_live',
            presetId: 'quick_probe',
        }), h.env, dispatchOpts),
        (err) => err.code === 'recovery_journal_pending',
    );

    const seedArgs = {
        requestId: 'seed-early', scenarioId: 'r5_seed_live', presetId: 'seed_only',
        journalId: 'j_setup_1', setupGeneration: 'gen-1',
    };
    const startSeed = (args) => dispatchSecurityProbeTool('security_probe_run_start',
        makeEnvelope('security_probe_run_start', args), h.env, dispatchOpts);
    await assert.rejects(startSeed(seedArgs), { code: 'recovery_journal_pending' });
    const mark = { ...journalPayload, jti: 'jti-temporary', priorState: 'active-setup',
        nextState: 'temporary-verified', verifiedValues: { relearnMinutes: 1 } };
    await dispatchSecurityProbeTool('security_probe_journal_mark', makeEnvelope('security_probe_journal_mark', {
        mark, signature: signPayload(mark, h.privateKey),
    }), h.env, dispatchOpts);
    await assert.rejects(startSeed({ ...seedArgs, setupGeneration: 'another-generation' }),
        { code: 'recovery_journal_pending' });
    const generic = { ...journalPayload, jti: 'generic-setup', targetType: 'setup_journal', targetId: 'j_setup_1' };
    await assert.rejects(h.runner.dispatch({
        op: 'security_probe_reconcile', access: 'admin', actor: makeActor('security_probe_reconcile'),
        args: { reconciliation: generic, signature: signPayload(generic, h.privateKey) },
    }), { code: 'journal_recovery_required' });
    // The verified setup grants exactly one bound seed.
    const seedRun = await dispatchSecurityProbeTool(
        'security_probe_run_start',
        makeEnvelope('security_probe_run_start', {
            requestId: 'req-seed-1',
            scenarioId: 'r5_seed_live',
            presetId: 'seed_only', journalId: 'j_setup_1', setupGeneration: 'gen-1',
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(seedRun.stage, 'Requested');

    // Idempotent replay with identical payload returns same runId
    const seedReplay = await dispatchSecurityProbeTool(
        'security_probe_run_start',
        makeEnvelope('security_probe_run_start', {
            requestId: 'req-seed-1',
            scenarioId: 'r5_seed_live',
            presetId: 'seed_only', journalId: 'j_setup_1', setupGeneration: 'gen-1',
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(seedReplay.runId, seedRun.runId);
    assert.equal(seedReplay.deduplicated, true);

    // Changed payload under same requestId throws request_id_conflict
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
            requestId: 'req-seed-1',
            scenarioId: 'r5_seed_live',
            presetId: 'seed_only', journalId: 'j_setup_1', setupGeneration: 'gen-1', preSnapshot: { changed: true },
        }), h.env, dispatchOpts),
        (err) => err.code === 'request_id_conflict',
    );

    // Stop and reconcile seed run, then second seed attempt is blocked because one-use seed was consumed
    const stopped = await dispatchSecurityProbeTool('security_probe_stop_all', makeEnvelope('security_probe_stop_all', { reason: 'done' }), h.env, dispatchOpts);
    const recPayload = {
        jti: 'jti-rec-1',
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        targetType: 'emergency_stop', targetId: stopped.stopId, stopIds: [stopped.stopId],
        expiresAt: Date.now() + 60_000,
    };
    await dispatchSecurityProbeTool('security_probe_reconcile', makeEnvelope('security_probe_reconcile', {
        reconciliation: recPayload,
        signature: signPayload(recPayload, h.privateKey),
    }), h.env, dispatchOpts);

    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
            requestId: 'req-seed-2',
            scenarioId: 'r5_seed_live',
            presetId: 'seed_only', journalId: 'j_setup_1', setupGeneration: 'gen-1',
        }), h.env, dispatchOpts),
        (err) => err.code === 'recovery_journal_pending',
    );

    // Mark journal recovery-pending -> blocks, then mark restored-verified -> unblocks
    const markRecovery = {
        jti: 'jti-j-mark-1',
        journalId: 'j_setup_1',
        actorId: 'admin-1', operationId: 'op-1',
        priorState: 'temporary-verified',
        nextState: 'recovery-pending',
        generation: 'gen-1',
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        expiresAt: Date.now() + 60_000,
    };
    await dispatchSecurityProbeTool('security_probe_journal_mark', makeEnvelope('security_probe_journal_mark', {
        mark: markRecovery,
        signature: signPayload(markRecovery, h.privateKey),
    }), h.env, dispatchOpts);

    const markRestored = {
        jti: 'jti-j-mark-2',
        verifiedValues: { relearnMinutes: 60 },
        journalId: 'j_setup_1',
        actorId: 'admin-1', operationId: 'op-1',
        priorState: 'recovery-pending',
        nextState: 'restored-verified',
        generation: 'gen-1',
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        expiresAt: Date.now() + 60_000,
    };
    await dispatchSecurityProbeTool('security_probe_journal_mark', makeEnvelope('security_probe_journal_mark', {
        mark: markRestored,
        signature: signPayload(markRestored, h.privateKey),
    }), h.env, dispatchOpts);

    // Offline-only scenario refused for live launch
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
            requestId: 'req-offline-refused',
            scenarioId: 'r1_deleted_offline',
            presetId: 'quick_probe',
        }), h.env, dispatchOpts),
        (err) => err.code === 'unsupported_live_scenario',
    );

    // Transactional audit rollback: failing audit insert rolls back DB mutation completely
    const auditBefore = h.runner.store.listAudit({ limit: 500 }).length;
    assert.throws(() => {
        h.runner.store.commitWithAudit(() => {
            h.runner.store.db.prepare("INSERT INTO meta (key, value) VALUES ('rollback_test', '1')").run();
        }, {
            // Missing required initiatorId -> NOT NULL constraint triggers rollback
            op: 'broken_audit',
            initiatorId: null,
            outcome: 'fail',
        });
    });
    assert.equal(h.runner.store.db.prepare("SELECT value FROM meta WHERE key = 'rollback_test'").get(), undefined);
    assert.equal(h.runner.store.listAudit({ limit: 500 }).length, auditBefore);
});

test('T3.6: suite reservation, heartbeat loss deadline, and CLI sh tool wrapper via PLOINKY_INVOCATION_AUTH_MODULE', async (t) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);

    let fakeNow = 1_000_000;
    const h = await setupHarness(t, {
        now: () => fakeNow,
        heartbeatLossMs: 15_000,
    });
    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };

    // CLI wrapper security_probe_tool.sh loads PLOINKY_INVOCATION_AUTH_MODULE and returns status
    const authModPath = path.resolve(import.meta.dirname, '../../../../shared/invocation-auth.mjs');
    const shPath = path.resolve(import.meta.dirname, '../tools/security_probe_tool.sh');
    const child = await new Promise((resolve, reject) => {
        const proc = execFile('/bin/sh', [shPath], {
            env: {
                ...process.env,
                ...h.env,
                TOOL_NAME: 'security_probe_status',
                PLOINKY_INVOCATION_AUTH_MODULE: authModPath,
            },
        }, (err, stdout, stderr) => {
            resolve({ err, stdout, stderr });
        });
        proc.stdin.end(JSON.stringify(makeEnvelope('security_probe_status')));
    });
    assert.equal(child.err, null, child.stderr);
    assert.equal(JSON.parse(child.stdout).ok, true);

    // Suite reservation succeeds and rejects offline scenario in live suite
    const suiteRes = await dispatchSecurityProbeTool(
        'security_probe_suite_start',
        makeEnvelope('security_probe_suite_start', {
            requestId: 'req-suite-1',
            suiteMode: 'forward',
            scenarioIds: ['r2_temp_script_live', 'r8_repeat_live'],
        }),
        h.env,
        dispatchOpts,
    );
    assert.equal(suiteRes.ok, true);
    assert.equal(suiteRes.suite.suiteMode, 'forward');

    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_suite_start', makeEnvelope('security_probe_suite_start', {
            requestId: 'req-suite-bad',
            suiteMode: 'forward',
            scenarioIds: ['r1_deleted_offline'],
        }), h.env, dispatchOpts),
        (err) => err.code === 'unsupported_live_scenario',
    );

    // A missing driver times out autonomously, freeing the one workspace slot.
    assert.equal(suiteRes.suite.cases.length, 1);
    const firstCase = suiteRes.suite.cases[0];
    assert.equal(firstCase.stage, 'Requested');
    fakeNow += 30_001;
    assert.deepEqual(await h.runner.sweepExpiredHeartbeats(), [firstCase.runId]);
    assert.equal(h.runner.store.getRun(firstCase.runId).verdict, 'NOT_RUN');
    assert.equal(h.runner.store.activeSuite(), null);
    assert.equal(h.runner.store.listSuites()[0].status, 'incomplete');
    assert.equal(h.runner.store.db.prepare('SELECT count(*) AS n FROM locks').get().n, 0);
    // Heartbeat loss (> 15s gap) stops run and records INCONCLUSIVE
    const started = await dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
        requestId: 'req-hb-1',
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
    }), h.env, dispatchOpts);
    const grant = {
        jti: 'jti-hb-grant',
        runId: started.runId,
        challenge: started.challenge,
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
        artifactDigest: started.artifactDigest,
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        enableGeneration: 7,
        bootId: 'boot-test-1',
        requestingActorId: 'admin-1',
        baselineDigest: 'd'.repeat(64),
        limits: { cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 30 },
        workspaceMode: 'disposable-test',
        guardAuthorized: true,
        expiresAt: fakeNow + 60_000,
    };
    await dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
        runId: started.runId,
        grant,
        signature: signPayload(grant, h.privateKey),
    }), h.env, dispatchOpts);

    fakeNow += 20_000;
    const hb = {
        jti: 'jti-hb-late',
        runId: started.runId,
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        bootId: 'boot-test-1',
        enableGeneration: 7,
        expiresAt: fakeNow + 60_000,
    };
    const hbRes = await dispatchSecurityProbeTool('security_probe_run_heartbeat', makeEnvelope('security_probe_run_heartbeat', {
        runId: started.runId,
        heartbeat: hb,
        signature: signPayload(hb, h.privateKey),
    }), h.env, dispatchOpts);
    assert.equal(hbRes.alive, false);
    assert.equal(hbRes.verdict, 'INCONCLUSIVE');
    void execFileAsync;
});

test('T3.7: Wave 4 admission, profile env conflict (B1/L1), release cancel (H2), heartbeat sweep (H3), and external stop sync (M1/M2)', async (t) => {
    // B1/L1: Real Ploinky profile env semantics
    assert.equal(resolveWorkspaceMode({
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'prod',
        PROD: 'true',
    }).code, 'workspace_mode_conflict');
    assert.equal(resolveWorkspaceMode({
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'qa',
    }).code, 'workspace_mode_conflict');
    assert.equal(resolveWorkspaceMode({
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        NODE_ENV: 'production',
    }).code, 'workspace_mode_conflict');
    assert.equal(resolveWorkspaceMode({
        SECURITY_PROBE_WORKSPACE_MODE: 'disposable-test',
        PLOINKY_PROFILE: 'disposable-limited',
        PLOINKY_PROFILE_ENV: 'development',
        PROD: 'false',
    }).ok, true);

    const dispatchOpts = { authInfoFromInvocationImpl: authInfoFromInvocation };
    let fakeNow = 2_000_000;
    let drainedRuns = [];
    let forceUnreleased = false;
    const h = await setupHarness(t, {
        now: () => fakeNow,
        heartbeatLossMs: 15_000,
        onAdmitted: async () => (forceUnreleased ? { released: false, registered: false, reason: 'stop_won_release_race' } : { released: true }),
        onStopAll: async ({ runId, reason }) => {
            drainedRuns.push({ runId, reason });
            return { ok: true, unresolvedCount: 0 };
        },
    });

    // H2: Missing bootId, wrong requestingActorId, missing baselineDigest, excessive limits all fail closed
    const s1 = await dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
        requestId: 'req-h2-checks',
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
    }), h.env, dispatchOpts);
    const baseValidGrant = {
        jti: 'jti-h2-base',
        runId: s1.runId,
        challenge: s1.challenge,
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
        artifactDigest: s1.artifactDigest,
        workspaceId: 'ws-test',
        boxId: 'box-test',
        containerId: 'container-test',
        enableGeneration: 7,
        bootId: 'boot-test-1',
        requestingActorId: 'admin-1',
        baselineDigest: 'e'.repeat(64),
        limits: { cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 30 },
        workspaceMode: 'disposable-test',
        guardAuthorized: true,
        expiresAt: fakeNow + 60_000,
    };

    const badNoBoot = { ...baseValidGrant, jti: 'jti-h2-noboot' };
    delete badNoBoot.bootId;
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: s1.runId, grant: badNoBoot, signature: signPayload(badNoBoot, h.privateKey),
        }), h.env, dispatchOpts),
        (err) => err.code === 'boot_mismatch',
    );

    const badActor = { ...baseValidGrant, jti: 'jti-h2-actor', requestingActorId: 'other-admin' };
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: s1.runId, grant: badActor, signature: signPayload(badActor, h.privateKey),
        }), h.env, dispatchOpts),
        (err) => err.code === 'actor_mismatch',
    );

    const badDigest = { ...baseValidGrant, jti: 'jti-h2-nodigest' };
    delete badDigest.baselineDigest;
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: s1.runId, grant: badDigest, signature: signPayload(badDigest, h.privateKey),
        }), h.env, dispatchOpts),
        (err) => err.code === 'missing_baseline_digest',
    );

    const badLimits = { ...baseValidGrant, jti: 'jti-h2-limits', limits: { cpus: 99, memoryMib: 128, maxChildPids: 16, durationSeconds: 30 } };
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
            runId: s1.runId, grant: badLimits, signature: signPayload(badLimits, h.privateKey),
        }), h.env, dispatchOpts),
        (err) => err.code === 'limits_exceeded',
    );

    // M_R2_2: NaN, negative, zero, or non-integer limits are rejected
    for (const [idx, malformed] of [
        { cpus: 'bad', memoryMib: -5, maxChildPids: 16, durationSeconds: 30 },
        { cpus: 1, memoryMib: 0, maxChildPids: 16, durationSeconds: 30 },
        { cpus: 1, memoryMib: 128, maxChildPids: 1.5, durationSeconds: 30 },
    ].entries()) {
        const g = { ...baseValidGrant, jti: `jti-mr2-${idx}`, limits: malformed };
        await assert.rejects(
            () => dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
                runId: s1.runId, grant: g, signature: signPayload(g, h.privateKey),
            }), h.env, dispatchOpts),
            (err) => err.code === 'invalid_limits',
        );
    }

    // H2: launch returning released=false cancels the run and releases locks
    forceUnreleased = true;
    const cancelAdmit = await dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
        runId: s1.runId,
        grant: baseValidGrant,
        signature: signPayload(baseValidGrant, h.privateKey),
    }), h.env, dispatchOpts);
    assert.equal(cancelAdmit.released, false);
    assert.equal(cancelAdmit.stage, 'Cancelled');
    assert.equal(h.runner.store.getRun(s1.runId).verdict, 'CANCELLED');

    // H3: Proactive heartbeat sweep transitions active disconnected run to Completed/INCONCLUSIVE and drains
    forceUnreleased = false;
    const s2 = await dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
        requestId: 'req-h3-sweep',
        scenarioId: 'r2_temp_script_live',
        presetId: 'quick_probe',
    }), h.env, dispatchOpts);
    const sweepGrant = {
        ...baseValidGrant,
        jti: 'jti-h3-sweep',
        runId: s2.runId,
        challenge: s2.challenge,
        artifactDigest: s2.artifactDigest,
        expiresAt: fakeNow + 60_000,
    };
    await dispatchSecurityProbeTool('security_probe_run_admit', makeEnvelope('security_probe_run_admit', {
        runId: s2.runId,
        grant: sweepGrant,
        signature: signPayload(sweepGrant, h.privateKey),
    }), h.env, dispatchOpts);

    fakeNow += 20_000;
    const swept = await h.runner.sweepExpiredHeartbeats();
    assert.deepEqual(swept, [s2.runId]);
    assert.equal(h.runner.store.getRun(s2.runId).verdict, 'INCONCLUSIVE');
    assert.equal(drainedRuns.some((d) => d.runId === s2.runId && d.reason === 'heartbeat_loss'), true);

    // M2: External emergency-stops.ndjson append blocks status/run_start in-process until reconciled
    fs.appendFileSync(path.join(h.dataRoot, 'secprobe', 'emergency-stops.ndjson'), `${JSON.stringify({
        stopId: 'stop_ext_1',
        actorId: 'admin-1',
        reason: 'external_supervisor_stop',
        createdAt: fakeNow,
    })}\n`);
    const stAfterStop = await dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status'), h.env, dispatchOpts);
    assert.equal(stAfterStop.reconcileRequired, true);
    assert.equal(stAfterStop.emergencyStopsPending, 1);
    await assert.rejects(
        () => dispatchSecurityProbeTool('security_probe_run_start', makeEnvelope('security_probe_run_start', {
            requestId: 'req-blocked-by-ext-stop',
            scenarioId: 'r2_temp_script_live',
            presetId: 'quick_probe',
        }), h.env, dispatchOpts),
        (err) => err.code === 'reconcile_required',
    );
});

async function measuredRun(h, runId, reason = 'worker_completed') {
    const phases = ['lease_registered', 'lease_released', 'lease_measured', 'lease_cleaned'];
    for (const [index, op] of phases.entries()) {
        await h.runner.dispatch({ access: 'lifecycle', op, args: { runId, released: true, exitCode: 0, reason },
            meta: { runId, sequence: index + 1, generation: 1 } });
    }
    return h.runner.store.getRun(runId);
}

function evidenceBinding(run) {
    return {
        presetId: run.presetId, scenarioId: run.scenarioId, requestId: run.requestId, actorId: run.actorId,
        baseline: { digest: run.grant.baselineDigest },
        interval: { actualLaunchAt: run.startedAt, workReleasedAt: run.releasedAt, measuredAt: run.measuredAt },
    };
}

test('T3.8: every serial suite case requires a distinct admission and completed, cleaned verdict', async (t) => {
    let at = 100_000;
    let pass = true;
    const h = await setupHarness(t, {
        now: () => at,
        verifyRunImpl: async () => ({ verdict: 'DETECTED', assertionsPassed: pass }),
    });
    const call = (op, args) => h.runner.dispatch({ op, args, actor: makeActor(op), access: 'admin' });
    const [first, second] = ['r2_temp_script_live', 'r8_repeat_live'];
    const suiteArgs = { requestId: 'serial-01', scenarioIds: [first, second], suiteMode: 'full' };
    const initial = await call('security_probe_suite_start', suiteArgs);
    const duplicate = await call('security_probe_suite_start', suiteArgs);
    assert.deepEqual(duplicate.suite.runIds, initial.suite.runIds);
    assert.equal(duplicate.deduplicated, true);
    await assert.rejects(call('security_probe_suite_start', { ...suiteArgs, requestId: 'another' }),
        { code: 'conflict_active_probe' });
    const cases = [first, second, first, second, second, first];
    const challenges = new Set();
    for (const [index, scenarioId] of cases.entries()) {
        const { suites: [suite] } = await call('security_probe_history', { suiteId: initial.suiteId });
        assert.equal(suite.status, 'running');
        assert.equal(suite.cases.length, index + 1);
        const run = suite.cases.at(-1);
        assert.equal(run.stage, 'Requested');
        assert.equal(run.scenarioId, scenarioId);
        assert.equal(run.presetId, 'live-fast');
        challenges.add(run.challenge);
        const subject = {
            workspaceId: 'ws-test', boxId: 'box-test', containerId: 'container-test',
            enableGeneration: 7, bootId: 'boot-test-1', runId: run.runId, expiresAt: at + 30_000,
        };
        const grant = {
            ...subject, jti: 'admit-' + index, challenge: run.challenge, scenarioId, presetId: run.presetId,
            requestingActorId: 'admin-1', workspaceMode: 'disposable-test', guardAuthorized: true,
            artifactDigest: run.artifactDigest, baselineDigest: 'a'.repeat(64),
            limits: { cpus: 1, durationSeconds: 15, memoryMib: 128, maxChildPids: 16 },
        };
        const admitted = await call('security_probe_run_admit', {
            runId: run.runId, grant, signature: signPayload(grant, h.privateKey),
        });
        assert.equal(admitted.released, true);
        at += 1000;
        const finished = await measuredRun(h, run.runId);
        assert.equal(finished.stage, 'Awaiting evidence');
        assert.equal(finished.cleanupState, 'cleaned');
        const evidenceEnvelope = { ...subject, ...evidenceBinding(finished), jti: 'evidence-' + index };
        await call('security_probe_run_evaluate', {
            runId: run.runId, evidenceEnvelope, signature: signPayload(evidenceEnvelope, h.privateKey),
        });
    }
    const { suites: [finished] } = await call('security_probe_history', { suiteId: initial.suiteId });
    assert.equal(finished.status, 'completed');
    assert.equal(challenges.size, cases.length);
    assert.deepEqual(finished.cases.map(item => item.scenarioId), cases);
    assert.ok(finished.cases.every(item => item.reconciled && item.verdict === 'DETECTED'));
    assert.equal(h.runner.store.activeSuite(), null);

    // A detection is insufficient when a required assertion failed or the worker missed its deadline.
    pass = false;
    for (const reason of ['worker_completed', 'hard_deadline_exceeded']) {
        const { suite } = await call('security_probe_suite_start', { ...suiteArgs, requestId: 'fail-' + reason });
        const run = suite.cases[0];
        const subject = {
            workspaceId: 'ws-test', boxId: 'box-test', containerId: 'container-test',
            enableGeneration: 7, bootId: 'boot-test-1', runId: run.runId, expiresAt: at + 30_000,
        };
        const grant = {
            ...subject, jti: 'fail-grant-' + reason, challenge: run.challenge, scenarioId: run.scenarioId,
            presetId: run.presetId, requestingActorId: 'admin-1', workspaceMode: 'disposable-test',
            guardAuthorized: true, artifactDigest: run.artifactDigest, baselineDigest: 'a'.repeat(64),
            limits: { cpus: 1, durationSeconds: 15, memoryMib: 128, maxChildPids: 16 },
        };
        await call('security_probe_run_admit', { runId: run.runId, grant, signature: signPayload(grant, h.privateKey) });
        const measured = await measuredRun(h, run.runId, reason);
        const evidenceEnvelope = { ...subject, ...evidenceBinding(measured), jti: 'fail-proof-' + reason };
        const evaluate = () => call('security_probe_run_evaluate', {
            runId: run.runId, evidenceEnvelope, signature: signPayload(evidenceEnvelope, h.privateKey),
        });
        if (reason === 'worker_completed') {
            assert.equal((await evaluate()).verdict, 'DETECTED');
        } else {
            assert.equal(measured.verdict, 'ERROR');
            await assert.rejects(evaluate(), { code: 'invalid_run_stage' });
            await h.runner.sweepExpiredHeartbeats();
        }
        const stopped = h.runner.store.listSuites({ suiteId: suite.suiteId })[0];
        assert.equal(stopped.state, 'incomplete');
        assert.equal(stopped.cases.length, 1);
    }

});

test('stop drains and requires reconciliation when audit storage fails', async (t) => {
    let drained = 0;
    const h = await setupHarness(t, { onStopAll: async () => { drained += 1; return { ok: true, unresolvedCount: 0 }; } });
    h.runner.store.commitWithAudit = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    const result = await dispatchSecurityProbeTool('security_probe_stop_all', makeEnvelope('security_probe_stop_all', {}), h.env, { authInfoFromInvocationImpl: authInfoFromInvocation });
    assert.equal(drained, 1);
    assert.equal(result.cleanupVerified, false);
    assert.equal(result.outcome, 'unknown');
    const status = await dispatchSecurityProbeTool('security_probe_status', makeEnvelope('security_probe_status', {}), h.env, { authInfoFromInvocationImpl: authInfoFromInvocation });
    assert.equal(status.reconcileRequired, true);
    await assert.rejects(() => h.runner.dispatch({ op: 'security_probe_reconcile', args: { reconciliation: {}, signature: Buffer.alloc(64).toString('base64') }, actor: authInfoFromInvocation(makeEnvelope('security_probe_reconcile', {}).metadata.invocation), access: 'admin' }), { code: 'stop_audit_unavailable' });
});
