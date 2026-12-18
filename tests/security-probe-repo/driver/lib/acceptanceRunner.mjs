import {
    checkA5Readiness,
    checkEnvironmentSafety,
    checkGuard,
    checkHardwareLimitsPreflight,
    checkStorageQuotas,
    evaluateLiveAdmissionGuard,
    verifyWorkspaceRealPath,
} from './guard.mjs';
import { readJournalFile, SetupJournal } from './setupJournal.mjs';
import { signReconcile } from './signer.mjs';

export const LIVE_AUTH_ENV = 'SECPROBE_LIVE_AUTHORIZED';
export const T6_REQUIRED_CASES = Object.freeze([
    't6.positive_1', 't6.idempotency', 't6.positive_2',
    't6.interruption_recovery', 't6.stale_target', 't6.marketplace_stop',
]);

/**
 * Build a structured acceptance report separating executed, passed, failed, skipped, blocked,
 * and zero-test cases. Never reports blocked or zero-test runs as PASS.
 */
export function buildAcceptanceReport({
    command,
    dryRun = false,
    cases = [],
    guard = null,
    metadata = {},
} = {}) {
    const executed = cases.filter((c) => c.status === 'PASS' || c.status === 'FAIL');
    const passed = cases.filter((c) => c.status === 'PASS');
    const failed = cases.filter((c) => c.status === 'FAIL');
    const skipped = cases.filter((c) => c.status === 'SKIPPED' || c.status === 'NOT_RUN');
    const blocked = cases.filter((c) => c.status === 'BLOCKED');
    const zeroTest = cases.filter((c) => c.status === 'ZERO_TEST');

    let overallStatus = 'PASS';
    if (failed.length > 0) overallStatus = 'FAILED';
    else if (blocked.length > 0) overallStatus = 'BLOCKED';
    else if (zeroTest.length > 0 || executed.length === 0) overallStatus = 'INCOMPLETE';

    return {
        command,
        dryRun,
        overallStatus,
        pass: overallStatus === 'PASS',
        counts: {
            total: cases.length,
            executed: executed.length,
            passed: passed.length,
            failed: failed.length,
            skipped: skipped.length,
            blocked: blocked.length,
            zeroTest: zeroTest.length,
        },
        guard,
        cases,
        metadata,
    };
}

/**
 * Check whether live T6 execution is unlocked. Locked by default unless SECPROBE_LIVE_AUTHORIZED=1
 * AND all guard, realpath, environment safety, fixture revision, cgroup preflight, and storage quotas pass.
 */
export function checkLiveExecutionUnlock({
    env = process.env,
    fixture = null,
    preflight = null,
    quotas = null,
} = {}) {
    if (String(env?.[LIVE_AUTH_ENV] || '').trim() !== '1') {
        return {
            ok: false,
            code: 'live_execution_locked',
            reason: `${LIVE_AUTH_ENV}=1 is required to unlock live T6 acceptance execution.`,
        };
    }
    if (!fixture || !preflight || !quotas) {
        return {
            ok: false,
            code: 'live_execution_locked',
            reason: 'Live T6 acceptance requires verified fixture revisions/digests, hardware preflight, and storage quotas.',
        };
    }
    const guard = evaluateLiveAdmissionGuard({ env, fixture, preflight, quotas });
    if (!guard.ok) {
        return {
            ok: false,
            code: guard.code || 'live_execution_locked',
            reason: guard.reason,
            guard,
        };
    }
    return { ok: true, code: null, reason: '', guard };
}

/**
 * Verify Marketplace Stop `409 stale_target` audit flow and running container preservation.
 */
export async function verifyMarketplaceStopStaleTarget({
    adminSession,
    ordinarySession = null,
    agentRef,
    findingId,
    staleTarget,
    inspectContainerFn,
} = {}) {
    const steps = [];
    if (ordinarySession) {
        const nonAdmin = await ordinarySession.marketplace({
            action: 'disable_agent',
            agentRef,
            instance: staleTarget.container,
            expectedInstanceId: 'secmon-not-an-instance',
            expectedEnableGeneration: 'secmon-not-a-generation',
        });
        if (nonAdmin.status !== 403) {
            return {
                ok: false,
                code: 'non_admin_not_refused',
                reason: `Expected 403 for non-administrator Marketplace call, got ${nonAdmin.status}.`,
                steps,
            };
        }
        steps.push({ step: 'non_admin_refusal', status: nonAdmin.status });
    }

    const reqResp = await adminSession.tool('security_monitor_finding_update', {
        id: findingId,
        action: 'stop_requested',
    });
    const requestId = reqResp?.requestId || reqResp?.finding?.stop?.requestId;
    if (!requestId) {
        return {
            ok: false,
            code: 'stop_request_audit_missing',
            reason: 'Monitor stop_requested did not return or persist a requestId.',
            steps,
        };
    }
    steps.push({ step: 'stop_requested', requestId });

    const beforeInspect = await inspectContainerFn();
    const stopResp = await adminSession.marketplace({
        action: 'disable_agent',
        agentRef,
        instance: staleTarget.container,
        expectedInstanceId: String(staleTarget.instanceId),
        expectedEnableGeneration: String(staleTarget.enableGeneration),
    });
    const afterInspect = await inspectContainerFn();

    const containerPreserved = (
        beforeInspect?.Id
        && afterInspect?.Id === beforeInspect.Id
        && afterInspect?.State?.Running === true
    );
    if (!containerPreserved) {
        return {
            ok: false,
            code: 'stale_stop_mutated_container',
            reason: 'Running container was stopped or replaced during stale_target Marketplace call.',
            steps,
        };
    }
    if (stopResp.status !== 409 || stopResp.body?.error !== 'stale_target') {
        return {
            ok: false,
            code: 'stale_target_expected',
            reason: `Expected 409 stale_target, got ${stopResp.status} ${stopResp.body?.error || ''}.`,
            steps,
        };
    }
    steps.push({ step: 'marketplace_stale_target', status: stopResp.status, error: stopResp.body?.error });

    const outcomeResp = await adminSession.tool('security_monitor_finding_update', {
        id: findingId,
        action: 'stop_outcome',
        requestId,
        outcome: 'stale_target',
        code: 'stale_target',
    });
    if (outcomeResp?.applied !== true || outcomeResp?.finding?.stop?.outcome !== 'stale_target') {
        return {
            ok: false,
            code: 'stop_outcome_audit_failed',
            reason: 'Monitor stop_outcome audit was not applied as stale_target.',
            steps,
        };
    }
    steps.push({ step: 'stop_outcome_audit', requestId, outcome: 'stale_target', applied: true });

    return { ok: true, code: null, requestId, steps };
}

/**
 * Verify duplicate requestId idempotency and modified payload rejection on `security_probe_run_start`.
 */
export async function verifyDuplicateRequestIdempotency({
    probeSession,
    requestId,
    scenarioId,
    presetId,
    modifiedPresetId,
} = {}) {
    const first = await probeSession.tool('security_probe_run_start', {
        requestId,
        scenarioId,
        presetId,
    });
    if (!first?.runId) {
        return { ok: false, code: 'run_start_failed', reason: 'Initial security_probe_run_start did not return runId.' };
    }
    const second = await probeSession.tool('security_probe_run_start', {
        requestId,
        scenarioId,
        presetId,
    });
    if (second?.runId !== first.runId) {
        return {
            ok: false,
            code: 'duplicate_request_not_idempotent',
            reason: `Repeated identical requestId returned ${second?.runId} instead of ${first.runId}.`,
        };
    }

    let conflictRejected = false;
    try {
        const changed = await probeSession.tool('security_probe_run_start', {
            requestId,
            scenarioId,
            presetId: modifiedPresetId,
        });
        if (changed?.ok === false || changed?.error) conflictRejected = true;
    } catch {
        conflictRejected = true;
    }
    if (!conflictRejected) {
        return {
            ok: false,
            code: 'modified_request_not_rejected',
            reason: 'Changed payload under existing requestId was not rejected.',
        };
    }
    return { ok: true, code: null, runId: first.runId };
}

/**
 * Run the `verify-guard` driver workflow.
 */
export function runVerifyGuard({
    env = process.env,
    fixture = null,
    preflight = null,
    quotas = null,
    a5Fixture = null,
    dryRun = false,
} = {}) {
    const cases = [];

    const str = checkGuard({
        authorized: env?.SECMON_ACCEPTANCE_AUTHORIZED,
        box: env?.SECMON_BOX_NAME,
        workspace: env?.SECMON_WORKSPACE,
        baseUrl: env?.SECMON_BASE_URL,
    });
    cases.push({
        id: 'guard.string_and_ports',
        status: str.ok ? 'PASS' : 'FAIL',
        code: str.code,
        detail: str.ok ? `workspace=${str.workspace} port=${str.port}` : str.reason,
    });

    const real = str.ok
        ? verifyWorkspaceRealPath(str.workspace, { gate: str.gate })
        : { ok: false, code: 'skipped_due_to_guard', reason: str.reason };
    cases.push({
        id: 'guard.workspace_realpath',
        status: str.ok ? (real.ok ? 'PASS' : 'FAIL') : 'BLOCKED',
        code: real.code,
        detail: real.ok ? `realPath=${real.realPath}` : real.reason,
    });

    const envSafe = checkEnvironmentSafety(env, { allowGate: Boolean(str.gate) });
    cases.push({
        id: 'guard.environment_safety',
        status: envSafe.ok ? 'PASS' : 'FAIL',
        code: envSafe.code,
        detail: envSafe.ok ? 'disposable-test environment verified' : envSafe.reason,
    });

    if (preflight) {
        const hw = checkHardwareLimitsPreflight(preflight);
        cases.push({
            id: 'guard.hardware_limits',
            status: hw.ok ? 'PASS' : 'FAIL',
            code: hw.code,
            detail: hw.ok ? `controllers=${hw.controllers.join(',')}` : hw.reason,
        });
    } else {
        cases.push({
            id: 'guard.hardware_limits',
            status: 'BLOCKED',
            code: 'missing_hardware_preflight',
            detail: 'Hardware limits preflight was not supplied.',
        });
    }

    if (quotas) {
        const q = checkStorageQuotas(quotas);
        cases.push({
            id: 'guard.storage_quotas',
            status: q.ok ? 'PASS' : 'FAIL',
            code: q.code,
            detail: q.ok ? `totalScratch=${q.totalScratchBytes} db=${q.dbVolumeLimitBytes}` : q.reason,
        });
    } else {
        cases.push({
            id: 'guard.storage_quotas',
            status: 'BLOCKED',
            code: 'storage_quotas_missing',
            detail: 'Independent scratch and DB storage quotas were not supplied.',
        });
    }

    const a5 = checkA5Readiness(a5Fixture);
    cases.push({
        id: 'guard.a5_readiness',
        status: a5.ok ? 'PASS' : 'SKIPPED',
        code: a5.code,
        detail: a5.reason,
    });

    if (fixture) {
        const full = evaluateLiveAdmissionGuard({ env, fixture, preflight, quotas });
        cases.push({
            id: 'guard.fixture_identity',
            status: full.ok ? 'PASS' : 'FAIL',
            code: full.code,
            detail: full.ok ? 'box, digests, revisions, and ownership verified' : full.reason,
        });
    }

    return buildAcceptanceReport({
        command: 'verify-guard',
        dryRun,
        cases,
        guard: { stringGuard: str, environmentSafety: envSafe },
    });
}

/**
 * Run `reconcile` or `setup-recover` workflow.
 */
export async function runSetupRecover({
    journalPath,
    lockPath,
    workspace,
    box,
    containerId = null,
    bootId = null,
    baseUrl,
    enableGeneration,
    actorId,
    privateKeyPem,
    keyId = null,
    monitorSession = null,
    probeSession = null,
    policyMonitor = null,
    continuousExclusion = false,
    uncertainOwnership = false,
    retireFixtureFn = null,
    dryRun = false,
} = {}) {
    const existing = readJournalFile(journalPath);
    if (dryRun) {
        return buildAcceptanceReport({
            command: 'setup-recover',
            dryRun: true,
            cases: [
                {
                    id: 'setup.journal_inspect',
                    status: existing ? 'PASS' : 'SKIPPED',
                    code: existing ? existing.state : 'no_pending_journal',
                    detail: existing
                        ? `Dry-run inspected journal ${existing.journalId} in state ${existing.state}.`
                        : 'Dry-run found no pending driver journal on disk.',
                },
            ],
        });
    }

    if (!monitorSession || !probeSession) {
        return buildAcceptanceReport({
            command: 'setup-recover',
            dryRun: false,
            cases: [
                {
                    id: 'setup.recover',
                    status: 'BLOCKED',
                    code: 'missing_sessions',
                    detail: 'Verified monitorSession and probeSession are required to execute setup recovery.',
                },
            ],
        });
    }

    const sj = new SetupJournal({
        journalPath,
        lockPath,
        workspace,
        box,
        containerId,
        bootId,
        baseUrl,
        enableGeneration,
        actorId,
        privateKeyPem,
        keyId,
    });
    const res = await sj.recover({
        monitorSession,
        probeSession,
        policyMonitor,
        continuousExclusion,
        uncertainOwnership,
        retireFixtureFn,
    });
    return buildAcceptanceReport({
        command: 'setup-recover',
        dryRun: false,
        cases: [
            {
                id: 'setup.recover',
                status: res.ok ? 'PASS' : 'FAIL',
                code: res.state,
                detail: `Setup journal resolved to state ${res.state}.`,
            },
        ],
        metadata: { result: res },
    });
}

/**
 * Reconcile nonterminal runner leases using a driver-signed `security_probe_reconcile` call.
 */
export async function runReconcile({
    probeSession = null,
    actorId = 'driver-operator',
    workspace,
    box,
    containerId = null,
    bootId = null,
    enableGeneration,
    targetType = 'run_lease',
    targetId,
    resolvedLeases = null,
    stopIds = null,
    dirsVerifiedRemoved = false,
    resolution = 'reconciled',
    outcome = 'driver_reconcile',
    privateKeyPem = null,
    keyId = null,
    dryRun = false,
} = {}) {
    if (dryRun) {
        return buildAcceptanceReport({
            command: 'reconcile',
            dryRun: true,
            cases: [
                {
                    id: 'reconcile.dry_run',
                    status: 'SKIPPED',
                    code: 'dry_run',
                    detail: 'Dry-run only; no reconciliation mutation sent.',
                },
            ],
        });
    }
    if (targetType === 'setup_journal') {
        return buildAcceptanceReport({ command: 'reconcile', dryRun: false, cases: [{ id: 'reconcile.execute', status: 'BLOCKED', code: 'setup_recovery_required', detail: 'Use verified setup recovery for setup journals.' }] });
    }
    if (!probeSession || !privateKeyPem || !targetId) {
        return buildAcceptanceReport({
            command: 'reconcile',
            dryRun: false,
            cases: [
                {
                    id: 'reconcile.execute',
                    status: 'BLOCKED',
                    code: 'missing_reconcile_inputs',
                    detail: 'probeSession, privateKeyPem, and targetId are required.',
                },
            ],
        });
    }
    if (targetType === 'run_lease' && !Array.isArray(resolvedLeases) && dirsVerifiedRemoved !== true) {
        return buildAcceptanceReport({
            command: 'reconcile',
            dryRun: false,
            cases: [
                {
                    id: 'reconcile.execute',
                    status: 'BLOCKED',
                    code: 'dirs_verification_required',
                    detail: 'Reconciling a run_lease requires explicit dirsVerifiedRemoved confirmation (--dirs-verified-removed or resolvedLeases).',
                },
            ],
        });
    }
    if (targetType === 'emergency_stop' && (!Array.isArray(stopIds) || stopIds.length !== 1 || stopIds[0] !== targetId)) {
        return buildAcceptanceReport({ command: 'reconcile', dryRun: false, cases: [{ id: 'reconcile.execute', status: 'BLOCKED', code: 'stop_id_required', detail: 'Emergency stop reconciliation requires its exact stop ID.' }] });
    }
    const effectiveResolvedLeases = Array.isArray(resolvedLeases)
        ? resolvedLeases
        : (targetType === 'run_lease' && targetId && dirsVerifiedRemoved === true
            ? [{ runId: targetId, dirsVerifiedRemoved: true, reason: outcome }]
            : undefined);
    const signed = signReconcile(
        {
            actorId,
            workspace,
            box,
            ...(containerId ? { containerId } : {}),
            ...(bootId ? { bootId } : {}),
            enableGeneration,
            targetType,
            targetId,
            resolution,
            outcome,
            ...(effectiveResolvedLeases ? { resolvedLeases: effectiveResolvedLeases } : {}),
            ...(stopIds ? { stopIds } : {}),
        },
        privateKeyPem,
        { keyId },
    );
    const resp = await probeSession.tool('security_probe_reconcile', {
        reconciliation: signed.reconciliation,
        signature: signed.signature,
    });
    const acked = Boolean(resp && resp.ok !== false && resp.acknowledged === true);
    const targetResolved = acked && (
        targetType === 'run_lease'
            ? (Array.isArray(resp.reconciledLeases) && resp.reconciledLeases.includes(targetId))
            : targetType === 'emergency_stop'
                ? Array.isArray(resp.reconciledStops) && resp.reconciledStops.includes(targetId)
                : targetType === 'setup_journal'
                    ? (resp.remainingJournals === 0 || resp.cleared === true)
                    : resp.cleared === true
    );
    return buildAcceptanceReport({
        command: 'reconcile',
        dryRun: false,
        cases: [
            {
                id: 'reconcile.execute',
                status: targetResolved ? 'PASS' : 'FAIL',
                code: targetResolved ? 'reconciled' : (acked ? 'reconcile_incomplete' : 'reconcile_failed'),
                detail: targetResolved
                    ? `Reconciled ${targetType} ${targetId} (cleared=${Boolean(resp.cleared)}).`
                    : (acked
                        ? `Runner did not resolve target ${targetType} ${targetId} (remainingLeases=${resp.remainingLeases ?? '?'}, remainingStops=${resp.remainingStops ?? '?'}).`
                        : 'Runner did not acknowledge reconciliation.'),
            },
        ],
        metadata: { response: resp },
    });
}

/**
 * Run T6 guarded local acceptance. Live execution is locked by default (`live_execution_locked`).
 */
export async function runT6Acceptance({
    env = process.env,
    dryRun = true,
    fixture = null,
    preflight = null,
    quotas = null,
    a5Fixture = null,
    executeLiveFn = null,
} = {}) {
    const unlock = checkLiveExecutionUnlock({ env, fixture, preflight, quotas });
    const a5 = checkA5Readiness(a5Fixture);

    if (dryRun || !unlock.ok) {
        const cases = [
            {
                id: 't6.live_gate',
                status: unlock.ok ? 'SKIPPED' : 'BLOCKED',
                code: unlock.ok ? 'dry_run' : unlock.code,
                detail: unlock.ok
                    ? 'Dry-run requested; live T6 checks were not executed.'
                    : unlock.reason,
            },
            {
                id: 't6.a5_pending',
                status: a5.ok ? 'SKIPPED' : 'SKIPPED',
                code: a5.code,
                detail: a5.reason,
            },
        ];
        return buildAcceptanceReport({
            command: 't6-acceptance',
            dryRun: true,
            cases,
            guard: unlock,
        });
    }

    if (typeof executeLiveFn !== 'function') {
        return buildAcceptanceReport({
            command: 't6-acceptance',
            dryRun: false,
            cases: [
                {
                    id: 't6.suite',
                    status: 'ZERO_TEST',
                    code: 'no_live_executor',
                    detail: 'No live acceptance test executor was provided.',
                },
            ],
            guard: unlock,
        });
    }

    const liveCases = await executeLiveFn({ guard: unlock.guard, a5 });
    const normalized = Array.isArray(liveCases) && liveCases.length > 0
        ? [...liveCases]
        : [{ id: 't6.suite', status: 'ZERO_TEST', code: 'zero_tests_executed', detail: 'Zero live cases executed.' }];
    for (const id of T6_REQUIRED_CASES) {
        const matches = normalized.filter((item) => item?.id === id);
        if (matches.length !== 1) {
            normalized.push({ id: `missing:${id}`, status: 'BLOCKED', code: 'mandatory_case_missing_or_duplicate', detail: `Mandatory case ${id} must occur exactly once.` });
        } else if (matches[0].status !== 'PASS' && matches[0].status !== 'FAIL' && matches[0].status !== 'BLOCKED' && matches[0].status !== 'ZERO_TEST') {
            normalized.push({ id: `incomplete:${id}`, status: 'BLOCKED', code: 'mandatory_case_incomplete', detail: `Mandatory case ${id} did not execute to a result.` });
        }
    }
    if (!a5.ok && !normalized.some((c) => c.id === 't6.a5_pending')) {
        normalized.push({ id: 't6.a5_pending', status: 'SKIPPED', code: a5.code, detail: a5.reason });
    }
    return buildAcceptanceReport({
        command: 't6-acceptance',
        dryRun: false,
        cases: normalized,
        guard: unlock,
    });
}
