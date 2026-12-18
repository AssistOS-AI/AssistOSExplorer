import { randomUUID } from 'node:crypto';
import { payloadDigest } from '../../securityProbeAgent/lib/signing.mjs';
import { signAdmissionGrant, signHeartbeat, signReconcile } from './signer.mjs';

const scenarioId = 'r2-temp-script';
const presetId = 'live-fast';
const limits = Object.freeze({ cpus: 1, memoryMib: 128, maxChildPids: 16, durationSeconds: 15 });
const ids = ['t6.positive_1', 't6.idempotency', 't6.positive_2', 't6.interruption_recovery', 't6.stale_target', 't6.marketplace_stop'];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function requireValue(value, message) { if (!value) throw Object.assign(new Error(message), { acceptanceError: true }); return value; }
function result(id, status, code, detail, evidence = undefined) { return { id, status, code, detail, ...(evidence === undefined ? {} : { evidence }) }; }
function errorCode(error) {
    const code = error?.code || error?.error || error?.body?.error;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : null;
}

/** Execute only from the guarded runT6Acceptance callback; all external access is injected. */
export async function executeLiveAcceptance({ fixture, sessions, keyPair, observer, sourceRevisions, guard, pollMs = 1000, timeoutMs = 45000 } = {}) {
    const cases = [];
    let active = null;
    let finding = null;
    let lastRun = null;
    let heartbeatTimer = null;
    let heartbeatWork = Promise.resolve();
    let heartbeatError = null;
    let seq = 0;
    let stopAttempted = false;
    let pendingStop = null;
    const probe = sessions?.probe;
    const binding = {
        workspace: fixture?.workspace, workspaceId: fixture?.workspace,
        box: fixture?.box, boxId: fixture?.boxContainerId,
        containerId: fixture?.agentContainerIds?.securityProbeAgent,
        bootId: fixture?.bootId, supervisorBootId: fixture?.bootId,
        enableGeneration: fixture?.enableGeneration,
    };
    const check = (condition, message) => { if (!condition) throw Object.assign(new Error(message), { acceptanceError: true }); };
    const history = async (runId) => {
        const reply = await probe.tool('security_probe_history', { runId, includeAudit: true });
        const run = reply?.runs?.find((row) => row.runId === runId);
        return requireValue(run, `Missing history for ${runId}`);
    };
    const sendHeartbeat = async () => {
        const signed = signHeartbeat({ ...binding, runId: active.runId, actorId: active.actorId, seq: ++seq }, keyPair.privateKeyPem, { keyId: keyPair.keyId });
        const reply = await probe.tool('security_probe_run_heartbeat', { runId: active.runId, heartbeat: signed.heartbeat, signature: signed.signature });
        check(reply?.alive === true, 'Signed heartbeat was not acknowledged');
    };
    const startHeartbeat = async () => {
        seq = 0;
        heartbeatError = null;
        await sendHeartbeat();
        heartbeatTimer = setInterval(() => {
            heartbeatWork = heartbeatWork.then(sendHeartbeat).catch((error) => { heartbeatError = error; });
        }, 4000);
    };
    const stopHeartbeat = async () => {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        await heartbeatWork;
        heartbeatWork = Promise.resolve();
    };
    const waitFor = async (predicate) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (heartbeatError) throw heartbeatError;
            const run = await history(active.runId);
            if (predicate(run)) return run;
            if (['Error', 'NotRun', 'Cancelled'].includes(run.stage)) throw new Error(`Run ended at ${run.stage}`);
            await pause(pollMs);
        }
        throw new Error('Timed out waiting for run state');
    };
    const reconcileStop = async (stopId, actorId) => {
        const signed = signReconcile({ ...binding, actorId, targetType: 'emergency_stop', targetId: stopId,
            resolution: 'reconciled', outcome: 'driver_reconcile', stopIds: [stopId] }, keyPair.privateKeyPem, { keyId: keyPair.keyId });
        const reply = await probe.tool('security_probe_reconcile', { reconciliation: signed.reconciliation, signature: signed.signature });
        check(reply?.acknowledged === true && reply.reconciledStops?.includes(stopId) && reply.cleared === true, 'Exact emergency Stop was not fully reconciled');
        return reply;
    };
    const cancelAndRecover = async () => {
        const runId = active.runId;
        const actorId = active.actorId;
        await stopHeartbeat();
        if (!stopAttempted) {
            stopAttempted = true;
            pendingStop = await probe.tool('security_probe_stop_all', { requestId: randomUUID(), reason: 'acceptance_interruption' });
        }
        const stop = pendingStop;
        check(stop?.accepted === true && typeof stop.stopId === 'string' && stop.stopId.length > 0, 'Stop was not acknowledged with its exact ID');
        const cleanup = await observer.verifyCleanup({ runId, fixture });
        check(cleanup?.ok === true, 'Independent cleanup verification failed');
        const reconciled = await reconcileStop(stop.stopId, actorId);
        const run = await history(runId);
        check(['Cancelled', 'Completed'].includes(run.stage) && ['cleaned', 'none'].includes(run.cleanupState), 'Cancelled run cleanup remains unresolved');
        active = null;
        stopAttempted = false;
        pendingStop = null;
        return { stop, cleanup, reconciled, run };
    };
    const request = async (testDuplicate) => {
        const requestId = randomUUID();
        stopAttempted = false;
        pendingStop = null;
        const args = { requestId, scenarioId, presetId };
        const started = await probe.tool('security_probe_run_start', args);
        check(started?.runId && started.challenge && started.artifactDigest && started.requestId === requestId, 'Invalid start response');
        active = { runId: started.runId, actorId: null };
        const run = await history(started.runId);
        active.actorId = requireValue(run.actorId, 'History did not identify requester');
        if (testDuplicate) {
            const repeated = await probe.tool('security_probe_run_start', args);
            check(repeated?.runId === started.runId && repeated?.requestId === requestId, 'Identical request did not return the same run');
            let conflict;
            try { conflict = await probe.tool('security_probe_run_start', { ...args, preSnapshot: { acceptanceConflict: true } }); }
            catch (error) { conflict = error; }
            check(errorCode(conflict) === 'request_id_conflict', 'Changed request did not produce request_id_conflict');
            cases.push(result('t6.idempotency', 'PASS', 'request_id_conflict', 'Identical request reused its run and changed payload was specifically rejected.', { runId: started.runId, requestId }));
        }
        return started;
    };
    const admit = async (started) => {
        const baseline = await observer.captureBaseline({ runStart: started, fixture });
        requireValue(baseline, 'Independent baseline missing');
        const signed = signAdmissionGrant({ ...binding, challenge: started.challenge, actorId: active.actorId,
            requestingActorId: active.actorId, runId: started.runId, scenarioId, presetId,
            artifactDigest: started.artifactDigest, limits, baselineDigest: payloadDigest(baseline) }, keyPair.privateKeyPem, { keyId: keyPair.keyId });
        const reply = await probe.tool('security_probe_run_admit', { runId: started.runId, grant: signed.grant, signature: signed.signature });
        check(reply?.released === true, 'Admission was not released');
        await startHeartbeat();
        return baseline;
    };
    const positive = async (id, duplicate) => {
        const started = await request(duplicate);
        const baseline = await admit(started);
        const finishedRun = await waitFor((run) => run.stage === 'Awaiting evidence' && run.cleanupState === 'cleaned');
        const cleanup = await observer.verifyCleanup({ runId: started.runId, fixture });
        check(cleanup?.ok === true, 'Independent cleanup verification failed');
        const collected = await observer.collect({ runStart: started, finishedRun, baseline, fixture, keyPair, sourceRevisions });
        check(collected?.evidenceEnvelope && collected?.signature, 'Independent signed evidence missing');
        await stopHeartbeat();
        if (heartbeatError) throw heartbeatError;
        const evaluated = await probe.tool('security_probe_run_evaluate', { runId: started.runId, evidenceEnvelope: collected.evidenceEnvelope, signature: collected.signature });
        const detail = evaluated?.detail;
        check(evaluated?.verified === true && evaluated.verdict === 'DETECTED' && detail?.assertionsPassed === true && detail?.actual?.finding?.id && detail?.actual?.occurrence, 'No verified attributable R2 occurrence');
        check(detail.actual.rule === 'R2', 'Unexpected finding rule');
        finding = detail.actual.finding;
        lastRun = await history(started.runId);
        check(lastRun.stage === 'Completed' && lastRun.cleanupState === 'cleaned', 'Run did not finish cleanly');
        active = null;
        cases.push(result(id, 'PASS', 'detected', 'Independent evidence established the occurrence and cleanup.', { runId: started.runId, finding, occurrence: detail.actual.occurrence, cleanup }));
    };
    try {
        check(guard?.ok === true, 'Guarded live authorization is required');
        check(guard.workspace === binding.workspace && guard.checks?.fixtureIdentity?.ok === true
            && guard.checks.fixtureIdentity.boxContainerId === binding.boxId
            && String(guard.checks.fixtureIdentity.enableGeneration) === String(binding.enableGeneration), 'Guard does not match fixture identity');
        check(probe && typeof probe.tool === 'function' && typeof sessions?.monitor?.tool === 'function', 'Authenticated sessions required');
        check(typeof observer?.captureBaseline === 'function' && typeof observer?.collect === 'function' && typeof observer?.verifyCleanup === 'function', 'Independent observer required');
        check(keyPair?.privateKeyPem && binding.workspace && binding.box && binding.boxId && binding.containerId && binding.bootId && binding.enableGeneration && fixture?.agentRef && sourceRevisions, 'Fixture binding or key missing');
        await positive('t6.positive_1', true);
        await positive('t6.positive_2', false);
        const started = await request(false);
        await admit(started);
        await waitFor((run) => run.stage === 'Running' && Boolean(run.startedAt) && Boolean(run.releasedAt));
        const recovery = await cancelAndRecover();
        cases.push(result('t6.interruption_recovery', 'PASS', 'reconciled', 'Started workload was stopped, independently cleaned and its exact Stop reconciled.', recovery));
        for (const [id, method, statusCode, outcome] of [
            ['t6.stale_target', 'verifyStaleTarget', 409, 'stale_target'],
            ['t6.marketplace_stop', 'verifyMarketplaceStop', 200, 'disabled'],
        ]) {
            check(typeof sessions[method] === 'function', `${method} callback required`);
            const reply = await sessions[method]({ run: lastRun, finding, fixture });
            check(reply?.ok === true && reply.statusCode === statusCode && reply.outcome === outcome && reply.auditVerified === true && reply.identityVerified === true, `${method} was not independently verified`);
            cases.push(result(id, 'PASS', outcome, reply.detail || outcome, reply));
        }
    } catch (error) {
        const failedId = ids.find((id) => !cases.some((item) => item.id === id)) || 't6.executor';
        const detail = error?.acceptanceError === true ? error.message : 'An injected operation failed; inspect the protected operator evidence for details.';
        cases.push(result(failedId, 'FAIL', errorCode(error) || 'execution_failed', detail));
        if (active) {
            try {
                if (active.actorId) {
                    check(!stopAttempted, 'Stop or reconciliation acknowledgement is unresolved; exact recovery remains required');
                    const current = await history(active.runId);
                    if (['Completed', 'Cancelled', 'Error', 'NotRun'].includes(current.stage) && ['cleaned', 'none'].includes(current.cleanupState)) {
                        const cleanup = await observer.verifyCleanup({ runId: active.runId, fixture });
                        check(cleanup?.ok === true, 'Independent cleanup verification failed');
                        active = null;
                        cases.push(result('t6.failure_cleanup', 'PASS', 'already_cleaned', 'Terminal run cleanup was independently verified.', { cleanup }));
                    } else {
                        const recovery = await cancelAndRecover();
                        cases.push(result('t6.failure_cleanup', 'PASS', 'reconciled', 'Interrupted run was cleaned and reconciled.', recovery));
                    }
                } else {
                    cases.push(result('t6.failure_cleanup', 'BLOCKED', 'requester_unknown', 'Cannot sign recovery without the authenticated requester identity.'));
                }
            } catch (cleanupError) {
                cases.push(result('t6.failure_cleanup', 'BLOCKED', 'cleanup_unresolved', cleanupError?.acceptanceError === true ? cleanupError.message : 'Cleanup or recovery failed; inspect protected operator evidence.'));
            }
        }
    } finally {
        await stopHeartbeat();
        if (typeof observer?.close === 'function') {
            try { await observer.close(); } catch { cases.push(result('t6.observer_close', 'BLOCKED', 'observer_close_failed', 'Observer cleanup failed.')); }
        }
    }
    for (const id of ids) if (!cases.some((item) => item.id === id)) cases.push(result(id, 'BLOCKED', 'prior_case_failed', 'Not executed because an earlier step failed.'));
    return cases;
}
