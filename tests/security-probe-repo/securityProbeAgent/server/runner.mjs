import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { assertAdministrator, identityOf } from '../lib/admin.mjs';
import { createJournalHandlers } from '../lib/journal.mjs';
import { adaptEvidenceEnvelopeForVerifier } from '../lib/evidenceEnvelope.mjs';
import { fail } from '../lib/errors.mjs';
import { assertRunId, createNonceHex, createRunId, REQUEST_ID_PATTERN, RUN_ID_PATTERN } from '../lib/ids.mjs';
import {
    callIpc,
    IPC_ADMIN_SECRET_ENV,
    IPC_LIFECYCLE_SECRET_ENV,
    IPC_SOCKET_ENV,
    startIpcServer,
    SUPERVISOR_SOCKET_ENV,
} from '../lib/ipc.mjs';
import {
    PRESETS,
    verifyBoundLeaf,
    verifyStorageQuotas,
    WORKLOAD_CEILINGS,
} from '../lib/limits.mjs';
import { assertToolAllowedInMode, resolveWorkspaceMode } from '../lib/mode.mjs';
import { loadFixtureBinding, requiresFixtureBinding } from '../lib/fixtureBinding.mjs';
import { assertWithinByteLimit, redactValue } from '../lib/redaction.mjs';
import { checkRuntime } from '../lib/runtimeCheck.mjs';
import { assertVerifiedEnvelope, loadVerificationKey, payloadDigest } from '../lib/signing.mjs';
import { openProbeStore } from '../lib/store.mjs';
import { materializeTemplate } from '../lib/templates.mjs';

export const DEFAULT_ADMIT_DEADLINE_MS = 30_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_HEARTBEAT_LOSS_MS = 15_000;
export const DEFAULT_EVIDENCE_WINDOW_MS = 120_000;

const VALID_ID_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;
const SUITE_MODES = new Set(['forward', 'repeat', 'reverse', 'full']);
const CATALOG_MODES = new Set(['offline', 'live', 'all']);
const CONTROL_TYPES = new Set(['positive', 'negative', 'ineligible', 'all']);
const LIFECYCLE_OPS = new Set([
    'lease_registered',
    'lease_released',
    'lease_measured',
    'lease_cleaned',
    'lease_failed',
]);

function assertPlainObject(value, label = 'input') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw fail('bad_request', `${label} must be a JSON object.`);
    }
    return value;
}

function assertAllowedKeys(obj, allowed, required = [], label = 'input') {
    assertPlainObject(obj, label);
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(obj)) {
        if (!allowedSet.has(key)) {
            throw fail('bad_request', `Unexpected field "${key}" in ${label}.`);
        }
    }
    for (const req of required) {
        if (obj[req] === undefined || obj[req] === null) {
            throw fail('bad_request', `Missing required field "${req}" in ${label}.`);
        }
    }
}

function normalizePreset(scenario, presetId) {
    if (presetId === 'seed_only') {
        return scenario.isSeed || scenario.id === 'r5-known-control' ? PRESETS.seed_only : null;
    }
    if (scenario.isSeed) return null;
    if (!Array.isArray(scenario.presets) && Object.hasOwn(PRESETS, presetId)) return PRESETS[presetId];
    if (presetId.startsWith('offline-')) return null;
    const fromScenario = Array.isArray(scenario?.presets)
        ? scenario.presets.find((item) => item && item.id === presetId)
        : null;
    if (!fromScenario) return null;
    return {
        id: fromScenario.id,
        cpus: Number(fromScenario.cpuBudget ?? fromScenario.cpus ?? 1),
        memoryMib: Number(fromScenario.memoryMib ?? 128),
        maxChildPids: Number(fromScenario.pidsBudget ?? fromScenario.maxChildPids ?? 16),
        threads: Number(fromScenario.threads ?? 4),
        durationSeconds: Number(fromScenario.maxDurationSeconds ?? fromScenario.durationSeconds ?? 30),
    };
}

function validateToolArgs(tool, args) {
    const input = args ?? {};
    if (tool === 'security_probe_status') {
        assertAllowedKeys(input, [], [], tool);
        return input;
    }
    if (tool === 'security_probe_catalog') {
        assertAllowedKeys(input, ['family', 'mode', 'controlType'], [], tool);
        if (input.family !== undefined && (typeof input.family !== 'string' || input.family.length > 64)) {
            throw fail('bad_request', 'Invalid catalog family filter.');
        }
        if (input.mode !== undefined && !CATALOG_MODES.has(input.mode)) {
            throw fail('bad_request', 'Invalid catalog mode filter.');
        }
        if (input.controlType !== undefined && !CONTROL_TYPES.has(input.controlType)) {
            throw fail('bad_request', 'Invalid catalog controlType filter.');
        }
        return input;
    }
    if (tool === 'security_probe_history') {
        assertAllowedKeys(input, ['runId', 'requestId', 'suiteId', 'limit', 'includeAudit'], [], tool);
        if (input.runId !== undefined && !RUN_ID_PATTERN.test(String(input.runId))) {
            throw fail('bad_request', 'Invalid runId.');
        }
        if (input.requestId !== undefined && (typeof input.requestId !== 'string' || input.requestId.length < 4 || input.requestId.length > 64)) {
            throw fail('bad_request', 'Invalid requestId.');
        }
        if (input.suiteId !== undefined && (typeof input.suiteId !== 'string' || input.suiteId.length < 4 || input.suiteId.length > 64)) {
            throw fail('bad_request', 'Invalid suiteId.');
        }
        if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
            throw fail('bad_request', 'limit must be an integer between 1 and 100.');
        }
        if (input.includeAudit !== undefined && typeof input.includeAudit !== 'boolean') {
            throw fail('bad_request', 'includeAudit must be a boolean.');
        }
        return input;
    }
    if (tool === 'security_probe_run_start') {
        assertAllowedKeys(input, ['requestId', 'scenarioId', 'presetId', 'preSnapshot', 'journalId', 'setupGeneration'], ['requestId', 'scenarioId', 'presetId'], tool);
        if (!REQUEST_ID_PATTERN.test(String(input.requestId))) throw fail('bad_request', 'Invalid requestId.');
        if (!VALID_ID_PATTERN.test(String(input.scenarioId))) throw fail('bad_request', 'Invalid scenarioId.');
        if (typeof input.presetId !== 'string' || !VALID_ID_PATTERN.test(input.presetId)) throw fail('bad_request', 'Invalid presetId.');
        if (input.preSnapshot !== undefined) assertPlainObject(input.preSnapshot, 'preSnapshot');
        return input;
    }
    if (tool === 'security_probe_suite_start') {
        assertAllowedKeys(input, ['requestId', 'suiteMode', 'scenarioIds', 'preSnapshot'], ['requestId', 'suiteMode', 'scenarioIds'], tool);
        if (!REQUEST_ID_PATTERN.test(String(input.requestId))) throw fail('bad_request', 'Invalid requestId.');
        if (!SUITE_MODES.has(input.suiteMode)) throw fail('bad_request', 'Invalid suiteMode.');
        if (!Array.isArray(input.scenarioIds) || input.scenarioIds.length < 1 || input.scenarioIds.length > 32) {
            throw fail('bad_request', 'scenarioIds must contain 1 to 32 entries.');
        }
        for (const id of input.scenarioIds) {
            if (!VALID_ID_PATTERN.test(String(id))) throw fail('bad_request', `Invalid scenarioId "${String(id)}".`);
        }
        if (input.preSnapshot !== undefined) assertPlainObject(input.preSnapshot, 'preSnapshot');
        return input;
    }
    if (tool === 'security_probe_run_admit') {
        assertAllowedKeys(input, ['runId', 'grant', 'signature'], ['runId', 'grant', 'signature'], tool);
        assertRunId(input.runId);
        assertPlainObject(input.grant, 'grant');
        if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
            throw fail('bad_request', 'Invalid signature.');
        }
        return input;
    }
    if (tool === 'security_probe_run_heartbeat') {
        assertAllowedKeys(input, ['runId', 'heartbeat', 'signature'], ['runId', 'heartbeat', 'signature'], tool);
        assertRunId(input.runId);
        assertPlainObject(input.heartbeat, 'heartbeat');
        if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
            throw fail('bad_request', 'Invalid signature.');
        }
        return input;
    }
    if (tool === 'security_probe_run_evaluate') {
        assertAllowedKeys(input, ['runId', 'postSnapshot', 'evidenceEnvelope', 'signature'], ['runId'], tool);
        assertRunId(input.runId);
        if (input.postSnapshot !== undefined) assertPlainObject(input.postSnapshot, 'postSnapshot');
        if (input.evidenceEnvelope !== undefined) {
            assertPlainObject(input.evidenceEnvelope, 'evidenceEnvelope');
            if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
                throw fail('bad_request', 'Signed evidenceEnvelope requires a valid signature.');
            }
        }
        return input;
    }
    if (tool === 'security_probe_stop_all') {
        assertAllowedKeys(input, ['reason', 'requestId'], [], tool);
        if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length < 1 || input.reason.length > 256)) {
            throw fail('bad_request', 'Invalid stop reason.');
        }
        if (input.requestId !== undefined && !REQUEST_ID_PATTERN.test(String(input.requestId))) {
            throw fail('bad_request', 'Invalid requestId.');
        }
        return input;
    }
    if (tool === 'security_probe_journal_begin') {
        assertAllowedKeys(input, ['journal', 'signature'], ['journal', 'signature'], tool);
        assertPlainObject(input.journal, 'journal');
        if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
            throw fail('bad_request', 'Invalid signature.');
        }
        return input;
    }
    if (tool === 'security_probe_journal_mark') {
        assertAllowedKeys(input, ['mark', 'signature'], ['mark', 'signature'], tool);
        assertPlainObject(input.mark, 'mark');
        if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
            throw fail('bad_request', 'Invalid signature.');
        }
        return input;
    }
    if (tool === 'security_probe_reconcile') {
        assertAllowedKeys(input, ['reconciliation', 'signature'], ['reconciliation', 'signature'], tool);
        assertPlainObject(input.reconciliation, 'reconciliation');
        if (typeof input.signature !== 'string' || input.signature.length < 16 || input.signature.length > 512) {
            throw fail('bad_request', 'Invalid signature.');
        }
        return input;
    }
    throw fail('bad_request', `Unknown Security Probe operation "${String(tool || '')}".`);
}

async function loadCatalogDefault() {
    return import('../lib/catalog.mjs');
}

async function loadVerifierDefault() {
    return import('../lib/verifier.mjs');
}

function readEmergencyStopsFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const lines = String(fs.readFileSync(filePath, 'utf8')).split('\n').filter((line) => line.trim());
    const out = [];
    for (const line of lines) {
        try {
            out.push(JSON.parse(line));
        } catch {
            // Preserve awareness of corrupt record without crashing.
            out.push({ stopId: `corrupt-${crypto.randomBytes(4).toString('hex')}`, actorId: 'unknown', reason: 'corrupt_emergency_stop_record', createdAt: Date.now() });
        }
    }
    return out;
}

function readLocalLeaseFiles(leaseDir) {
    if (!leaseDir || !fs.existsSync(leaseDir)) return [];
    const out = [];
    for (const name of fs.readdirSync(leaseDir)) {
        if (!name.endsWith('.json') || name.startsWith('.')) continue;
        try {
            out.push(JSON.parse(String(fs.readFileSync(path.join(leaseDir, name), 'utf8'))));
        } catch {
            out.push({ runId: name.replace(/\.json$/, ''), state: 'unresolved', reason: 'corrupt_lease_file', dirs: [] });
        }
    }
    return out;
}

export async function startRunner({
    env = process.env,
    socketPath = env[IPC_SOCKET_ENV],
    adminSecret = env[IPC_ADMIN_SECRET_ENV],
    lifecycleSecret = env[IPC_LIFECYCLE_SECRET_ENV],
    dataRoot = env.SECURITY_PROBE_DATA_ROOT || '/root',
    dbPath = env.SECURITY_PROBE_DB_PATH || path.join(dataRoot, 'secprobe', 'probe.sqlite'),
    leaseDir = env.SECURITY_PROBE_LEASE_DIR || path.join(dataRoot, 'secprobe', 'leases'),
    emergencyStopsFile = path.join(dataRoot, 'secprobe', 'emergency-stops.ndjson'),
    scratchRoots = [
        env.SECURITY_PROBE_DATA_SCRATCH_ROOT || path.join(dataRoot, 'secprobe', 'runs'),
        env.SECURITY_PROBE_TMP_SCRATCH_ROOT || '/tmp/secprobe/runs',
    ],
    generation = Number(env.SECURITY_PROBE_GENERATION || 1),
    bootId = env.SECURITY_PROBE_BOOT_ID || null,
    fixtureContext = {},
    maxDbBytes = WORKLOAD_CEILINGS.dbVolumeMib * 1024 * 1024,
    reserveBytes = 2 * 1024 * 1024,
    admitDeadlineMs = DEFAULT_ADMIT_DEADLINE_MS,
    heartbeatLossMs = DEFAULT_HEARTBEAT_LOSS_MS,
    evidenceWindowMs = DEFAULT_EVIDENCE_WINDOW_MS,
    now = () => Date.now(),
    fsApi = fs,
    catalogImpl = null,
    verifyRunImpl = null,
    cgroupCheckImpl = null,
    storageCheckImpl = null,
    onAdmitted = null,
    onStopAll = null,
    skipRuntimeCheck = false,
} = {}) {
    if (!skipRuntimeCheck) {
        await checkRuntime({ component: 'securityProbeRunner', exitOnFailure: false }).then((res) => {
            if (!res.ok) throw new Error(res.message);
        });
    }
    if (!socketPath) throw new Error('Runner requires IPC socket path.');
    if (!adminSecret || !lifecycleSecret || adminSecret === lifecycleSecret) {
        throw new Error('Runner requires distinct non-empty admin and lifecycle IPC secrets.');
    }

    const catalog = catalogImpl || await loadCatalogDefault();
    const verifier = verifyRunImpl ? { verifyRun: verifyRunImpl } : await loadVerifierDefault();

    const store = openProbeStore({
        dbPath,
        maxDbBytes,
        reserveBytes,
        now,
    });

    // Startup reconciliation: sync emergency-stops file & nonterminal local leases.
    const externalStops = readEmergencyStopsFile(emergencyStopsFile);
    for (const stop of externalStops) {
        if (!stop?.stopId) continue;
        const exists = store.db.prepare('SELECT stop_id FROM emergency_stops WHERE stop_id = ?').get(stop.stopId);
        if (!exists) {
            store.commitWithAudit(() => {
                store.db.prepare(`
                    INSERT INTO emergency_stops (stop_id, request_id, actor_id, reason, generation, source, reconciled, created_at)
                    VALUES (?, ?, ?, ?, ?, 'supervisor', 0, ?)
                `).run(
                    String(stop.stopId),
                    stop.requestId ?? null,
                    String(stop.actorId || 'unknown'),
                    String(stop.reason || 'emergency_stop'),
                    stop.generation ?? null,
                    Number(stop.createdAt) || now(),
                );
            }, {
                at: now(),
                op: 'startup_emergency_stop_sync',
                initiatorId: String(stop.actorId || 'system:supervisor'),
                priorState: null,
                nextState: 'unreconciled',
                reason: String(stop.reason || 'emergency_stop'),
                outcome: 'pending_reconcile',
                detail: { stopId: stop.stopId },
            });
        }
    }

    const localLeases = readLocalLeaseFiles(leaseDir);
    for (const lease of localLeases) {
        if (!lease?.runId || lease.state === 'cleaned') continue;
        const existing = store.db.prepare('SELECT run_id, state FROM leases WHERE run_id = ?').get(lease.runId);
        if (!existing || existing.state !== lease.state) {
            store.commitWithAudit(() => {
                store.db.prepare(`
                    INSERT INTO leases (run_id, generation, sequence, state, root_pid, root_start_time, dirs_json, measurements_json, reason, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        state = excluded.state,
                        reason = excluded.reason,
                        updated_at = excluded.updated_at
                `).run(
                    lease.runId,
                    Number(lease.generation ?? generation),
                    Number(lease.sequence ?? 0),
                    String(lease.state || 'unresolved'),
                    lease.rootPid ?? null,
                    lease.rootStartTime ?? null,
                    JSON.stringify(lease.dirs || []),
                    lease.measurements ? JSON.stringify(lease.measurements) : null,
                    lease.reason || 'startup_detected_nonterminal_lease',
                    now(),
                );
                store.db.prepare("UPDATE runs SET cleanup_state = CASE WHEN cleanup_state = 'cleaned' THEN cleanup_state ELSE 'unresolved' END WHERE run_id = ?")
                    .run(lease.runId);
            }, {
                at: now(),
                op: 'startup_lease_sync',
                initiatorId: 'system:runner',
                runId: lease.runId,
                priorState: existing?.state || null,
                nextState: String(lease.state || 'unresolved'),
                reason: 'nonterminal_lease_on_startup',
                outcome: 'pending_reconcile',
            });
        }
    }

    let reconcileRequired = (
        store.listLeases({ nonterminalOnly: true }).length > 0
        || store.listEmergencyStops({ unreconciledOnly: true }).length > 0
        || store.listRuns({ limit: 50 }).some((r) => !store.isTerminalStage(r.stage))
    );
    let unrecordedStop = false;

    // Never resume an interrupted batch against a new supervisor generation.
    const interruptedSuite = store.activeSuite();
    if (interruptedSuite) store.finishSuite(interruptedSuite, 'interrupted', 'runner_restarted');
    const lastLifecycleSeq = new Map();
    const expectedWorkspaceId = fixtureContext.workspaceId || env.SECURITY_PROBE_WORKSPACE_ID || env.PLOINKY_WORKSPACE_ROOT || null;
    const expectedBoxId = fixtureContext.boxId || env.SECURITY_PROBE_BOX_ID || null;
    const expectedContainerId = fixtureContext.containerId || env.SECURITY_PROBE_CONTAINER_ID || env.PLOINKY_CONTAINER_ID || null;
    const expectedEnableGeneration = fixtureContext.enableGeneration ?? (env.SECURITY_PROBE_ENABLE_GENERATION ? Number(env.SECURITY_PROBE_ENABLE_GENERATION) : null);

    function syncExternalEmergencyStops() {
        const stops = readEmergencyStopsFile(emergencyStopsFile);
        for (const stop of stops) {
            if (!stop?.stopId) continue;
            const exists = store.db.prepare('SELECT stop_id FROM emergency_stops WHERE stop_id = ?').get(stop.stopId);
            if (!exists) {
                store.commitWithAudit(() => {
                    store.db.prepare(`
                        INSERT INTO emergency_stops (stop_id, request_id, actor_id, reason, generation, source, reconciled, created_at)
                        VALUES (?, ?, ?, ?, ?, 'supervisor', 0, ?)
                    `).run(
                        String(stop.stopId),
                        stop.requestId ?? null,
                        String(stop.actorId || 'unknown'),
                        String(stop.reason || 'emergency_stop'),
                        stop.generation ?? null,
                        Number(stop.createdAt) || now(),
                    );
                }, {
                    at: now(),
                    op: 'runtime_emergency_stop_sync',
                    initiatorId: String(stop.actorId || 'system:supervisor'),
                    priorState: null,
                    nextState: 'unreconciled',
                    reason: String(stop.reason || 'emergency_stop'),
                    outcome: 'pending_reconcile',
                    detail: { stopId: stop.stopId },
                });
                reconcileRequired = true;
            }
        }
    }

    function currentKeyState() {
        if (requiresFixtureBinding(env)) {
            const result = loadFixtureBinding({ env, fsApi, now: now() });
            return result.ok ? result.keyState : { ok: false, reason: result.reasonCode, publicKeyPem: null };
        }
        return loadVerificationKey({ env, fsApi });
    }

    function runCgroupAndStorageChecks(preset) {
        const cgroupCheck = typeof cgroupCheckImpl === 'function'
            ? cgroupCheckImpl({ preset })
            : verifyBoundLeaf({ env, fsApi, requestedPreset: preset });
        if (!cgroupCheck.ok) {
            throw fail(cgroupCheck.reasonCode || 'admission_refused', cgroupCheck.reason || 'Cgroup verification failed.');
        }
        const storageCheck = typeof storageCheckImpl === 'function'
            ? storageCheckImpl({ preset })
            : verifyStorageQuotas({
                fsApi,
                scratchRoots,
                dbPath,
                walPath: `${dbPath}-wal`,
                dataRoot: path.dirname(dbPath),
                maxDbBytes,
                reserveBytes,
                requireQuotaMarkers: true,
            });
        if (!storageCheck.ok) {
            throw fail(storageCheck.reasonCode || 'storage_quota_exceeded', storageCheck.reason || 'Storage quota verification failed.');
        }
        return { cgroupCheck, storageCheck };
    }

    function verifyReplayAndExpiry(envelope, kind, runId = null) {
        const currentNow = now();
        if (!Number.isFinite(Number(envelope.expiresAt)) || Number(envelope.expiresAt) <= currentNow) {
            throw fail('grant_expired', `${kind} envelope has expired.`);
        }
        const nonceId = String(envelope.jti || envelope.nonce || '').trim();
        if (!nonceId) {
            throw fail('missing_nonce', `${kind} envelope requires a single-use jti/nonce.`);
        }
        return { nonceKey: `${kind}:${nonceId}`, expiresAt: Number(envelope.expiresAt) };
    }

    function verifyFixtureBinding(envelope) {
        if (requiresFixtureBinding(env)) {
            const result = loadFixtureBinding({ env, fsApi, now: now() });
            if (!result.ok) throw fail(result.reasonCode, result.reason);
            const b = result.binding;
            if ((envelope.workspaceId ?? envelope.workspace) !== b.workspace || envelope.boxId !== b.boxId
                || envelope.containerId !== b.containerId || envelope.enableGeneration !== b.enableGeneration
                || (envelope.bootId ?? envelope.supervisorBootId) !== b.bootId) {
                throw fail('fixture_identity_mismatch', 'Signed envelope does not match the active fixture binding.');
            }
            return;
        }
        if (!(expectedWorkspaceId && expectedBoxId && expectedContainerId && bootId
            && Number.isSafeInteger(expectedEnableGeneration) && expectedEnableGeneration > 0)) {
            throw fail('fixture_identity_missing', 'The disposable fixture identity is incomplete.');
        }
        const wsId = envelope.workspaceId ?? envelope.workspace;
        const boxId = envelope.boxId ?? envelope.box;
        const envBootId = envelope.bootId ?? envelope.supervisorBootId;
        if (expectedWorkspaceId && wsId !== expectedWorkspaceId) {
            throw fail('workspace_mismatch', 'Signed envelope workspaceId does not match this fixture.');
        }
        if (expectedBoxId && boxId !== expectedBoxId) {
            throw fail('box_mismatch', 'Signed envelope boxId does not match this fixture.');
        }
        if (expectedContainerId && envelope.containerId !== expectedContainerId) {
            throw fail('container_mismatch', 'Signed envelope containerId does not match this container.');
        }
        if (expectedEnableGeneration !== null && Number(envelope.enableGeneration) !== Number(expectedEnableGeneration)) {
            throw fail('generation_mismatch', 'Signed envelope enableGeneration does not match current generation.');
        }
        if (bootId && (!envBootId || envBootId !== bootId)) {
            throw fail('boot_mismatch', 'Signed envelope bootId does not match supervisor bootId.');
        }
    }

    async function drainReaperBestEffort({ reason, runId = null, stopId = null } = {}) {
        if (typeof onStopAll === 'function') {
            return onStopAll({ stopId, reason, runId });
        }
        if (env[SUPERVISOR_SOCKET_ENV] && lifecycleSecret) {
            const reply = await callIpc(env[SUPERVISOR_SOCKET_ENV], {
                id: `runner-drain-${stopId || runId || Date.now()}`,
                op: 'drain_reaper',
                args: { stopId, reason, runId },
            }, { secret: lifecycleSecret, timeoutMs: 5_000 });
            return reply?.result ?? null;
        }
        return null;
    }

    function expireRequest(run, at) {
        store.commitWithAudit(() => {
            const result = store.db.prepare(`
                UPDATE runs SET stage = 'NotRun', verdict = 'NOT_RUN', cleanup_state = 'none',
                    reconciled = 1, finished_at = ?, updated_at = ?
                WHERE run_id = ? AND stage = 'Requested'
            `).run(at, at, run.runId);
            if (!result.changes) throw fail('invalid_run_stage', 'Request already left the queue.');
            store.releaseLocksForRun(run.runId);
        }, {
            at, op: 'admission_timeout', initiatorId: 'system:runner', runId: run.runId,
            priorState: 'Requested', nextState: 'NotRun', reason: 'admit_deadline_expired', outcome: 'not_run',
        });
    }

    function deliveryExpired(run, at) {
        if (run.evidenceDeadlineAt !== null && at >= run.evidenceDeadlineAt) return 'evidence_window_expired';
        if (run.lastHeartbeatAt !== null && at - run.lastHeartbeatAt >= heartbeatLossMs) return 'heartbeat_loss';
        return null;
    }

    async function sweepExpiredHeartbeats() {
        syncExternalEmergencyStops();
        const at = now();
        const timedOut = [];
        const pending = store.db.prepare("SELECT run_id FROM runs WHERE stage NOT IN ('Completed','Cancelled','Error','NotRun')").all();
        for (const { run_id: id } of pending) {
            const run = store.getRun(id);
            if (!run || store.isTerminalStage(run.stage)) continue;
            if (run.stage === 'Requested') {
                if (at - run.createdAt >= admitDeadlineMs) {
                    expireRequest(run, at);
                    timedOut.push(id);
                }
                continue;
            }
            const reason = deliveryExpired(run, at);
            if (!reason) continue;
            const cleaned = run.cleanupState === 'cleaned';
            store.commitWithAudit(() => {
                store.db.prepare(`
                    UPDATE runs SET stage = 'Completed', verdict = 'INCONCLUSIVE', verdict_detail_json = ?,
                        reconciled = ?, finished_at = ?, updated_at = ? WHERE run_id = ?
                `).run(JSON.stringify({ reason }), Number(cleaned), at, at, id);
                if (cleaned) store.releaseLocksForRun(id);
            }, {
                at, op: 'heartbeat_loss_sweep', initiatorId: 'system:runner', runId: id,
                priorState: run.stage, nextState: 'Completed', reason, outcome: 'inconclusive',
            });
            if (!cleaned) {
                const result = await drainReaperBestEffort({ reason, runId: id }).catch(() => null);
                if (!result?.ok || store.getRun(id)?.cleanupState !== 'cleaned') reconcileRequired = true;
            }
            timedOut.push(id);
        }
        await advanceSuite();
        if (!store.activeSuite() && !store.db.prepare('SELECT 1 FROM locks LIMIT 1').get()
            && store.db.prepare('SELECT 1 FROM runs WHERE reconciled = 1 LIMIT 1 OFFSET ?').get(store.maxCompletedRuns)) {
            store.checkpointAndPrune({ timestamp: at });
        }
        return timedOut;
    }

    async function handleStatus() {
        syncExternalEmergencyStops();
        const modeInfo = resolveWorkspaceMode(env);
        const keyState = currentKeyState();
        const nonterminalLeases = store.listLeases({ nonterminalOnly: true });
        const pendingJournals = store.getPendingJournals();
        const emergencyStopsPending = store.listEmergencyStops({ unreconciledOnly: true });
        const activeRuns = store.listRuns({ limit: 20 }).filter((r) => !store.isTerminalStage(r.stage));
        const cgroupCheck = typeof cgroupCheckImpl === 'function'
            ? cgroupCheckImpl({ preset: null })
            : (modeInfo.ok && modeInfo.mode === 'disposable-test' ? verifyBoundLeaf({ env, fsApi }) : { ok: false, reasonCode: 'read_only_shared' });
        const storageCheck = typeof storageCheckImpl === 'function'
            ? storageCheckImpl({ preset: null })
            : (modeInfo.ok && modeInfo.mode === 'disposable-test'
                ? verifyStorageQuotas({
                    fsApi,
                    scratchRoots,
                    dbPath,
                    walPath: `${dbPath}-wal`,
                    dataRoot: path.dirname(dbPath),
                    maxDbBytes,
                    reserveBytes,
                    requireQuotaMarkers: true,
                })
                : { ok: false, reasonCode: 'read_only_shared' });
        const blockingReasons = [];
        if (!modeInfo.ok) blockingReasons.push(modeInfo.reason || modeInfo.code);
        else if (modeInfo.mode !== 'disposable-test') blockingReasons.push('Workspace is in read-only-shared mode.');
        if (!keyState.ok) blockingReasons.push(`Driver verification key unavailable (${keyState.reason}).`);
        if (reconcileRequired) blockingReasons.push('Startup reconciliation is required before new launches.');
        if (pendingJournals.length > 0) blockingReasons.push('Setup journal is pending restoration or recovery.');
        if (nonterminalLeases.length > 0) blockingReasons.push('Nonterminal cleanup lease is pending.');
        const modeStr = modeInfo.ok ? modeInfo.mode : 'invalid';
        const activeRun = activeRuns[0] || null;
        const fixtureReady = requiresFixtureBinding(env)
            ? Boolean(loadFixtureBinding({ env, fsApi, now: now() }).ok && modeInfo.ok && modeInfo.mode === 'disposable-test')
            : Boolean(expectedWorkspaceId && expectedBoxId && expectedContainerId && bootId
                && Number.isSafeInteger(expectedEnableGeneration) && expectedEnableGeneration > 0 && keyState.ok
                && modeInfo.ok && modeInfo.mode === 'disposable-test');
        if (modeInfo.mode === 'disposable-test' && !fixtureReady) blockingReasons.push('Disposable fixture identity is incomplete.');
        const activeSuite = store.activeSuite();
        if (activeSuite) blockingReasons.push('A serial suite is in progress.');
        return {
            mode: modeStr,
            workspaceMode: modeStr,
            modeValid: modeInfo.ok,
            modeReason: modeInfo.reason || '',
            generation,
            bootId,
            reconcileRequired,
            fixtureAdmitted: fixtureReady,
            targetAgent: String(env.PLOINKY_AGENT_ID || '').replace(/^agent:/, ''),
            activeSuiteId: activeSuite?.suiteId || null,
            driverSignedKeyReady: keyState.ok,
            limitsEnforced: Boolean(cgroupCheck?.ok),
            quotas: {
                rootScratchMiB: WORKLOAD_CEILINGS.scratchRootMib,
                tmpScratchMiB: WORKLOAD_CEILINGS.scratchRootMib,
                dbVolumeMiB: WORKLOAD_CEILINGS.dbVolumeMib,
                enforced: Boolean(storageCheck?.ok),
                ...store.storageStats(),
            },
            readiness: {
                canLaunch: fixtureReady && !activeSuite && !activeRun && !reconcileRequired && nonterminalLeases.length === 0 && pendingJournals.length === 0 && Boolean(cgroupCheck?.ok) && Boolean(storageCheck?.ok),
                verificationKeyConfigured: keyState.ok,
                verificationKeyReason: keyState.reason,
                keyId: keyState.keyId,
            },
            activeRun,
            activeLease: activeRun
                ? { runId: activeRun.runId, requestId: activeRun.requestId, stage: activeRun.stage, startedAt: activeRun.startedAt }
                : (nonterminalLeases[0] ? { runId: nonterminalLeases[0].runId, stage: nonterminalLeases[0].state } : null),
            activeLeaseCount: nonterminalLeases.length,
            journalPending: pendingJournals.length > 0,
            cleanupPending: nonterminalLeases.length > 0 || emergencyStopsPending.length > 0,
            pendingJournals: pendingJournals.map((j) => ({ journalId: j.journalId, state: j.state, seedUsed: j.seedUsed })),
            emergencyStopsPending: emergencyStopsPending.length,
            pendingStopIds: emergencyStopsPending.map(item => item.stopId),
            blockingReasons,
            a5Pending: true,
            limits: WORKLOAD_CEILINGS,
            storage: store.storageStats(),
            now: now(),
        };
    }

    async function handleCatalog(args) {
        const all = await catalog.listScenarios();
        return {
            scenarios: all.filter((entry) => {
                if (args.family && entry.family !== args.family) return false;
                if (args.mode && args.mode !== 'all') {
                    const modes = Array.isArray(entry.allowedModes) ? entry.allowedModes : [entry.mode];
                    if (!modes.includes(args.mode) && !modes.includes('both')) return false;
                }
                if (args.controlType && args.controlType !== 'all' && entry.controlType !== args.controlType) return false;
                return true;
            }),
            presets: Object.values(PRESETS),
        };
    }

    async function handleHistory(args) {
        if (args.runId) {
            const run = store.getRun(args.runId);
            const audit = args.includeAudit ? store.listAudit({ runId: args.runId, limit: args.limit || 100 }) : undefined;
            return redactValue({ runs: run ? [run] : [], suites: [], audit });
        }
        if (args.requestId) {
            const run = store.getRunByRequestId(args.requestId);
            const audit = args.includeAudit && run ? store.listAudit({ runId: run.runId, limit: args.limit || 100 }) : undefined;
            return redactValue({ runs: run ? [run] : [], suites: [], audit });
        }
        const runs = store.listRuns({ suiteId: args.suiteId || null, limit: args.limit || 50 });
        const suites = store.listSuites({ suiteId: args.suiteId || null, limit: args.limit || 50 });
        const audit = args.includeAudit ? store.listAudit({ limit: args.limit || 100 }) : undefined;
        return redactValue({ runs, suites, audit, journals: store.getPendingJournals() });
    }

    async function handleRunStart(args, actor, suiteId = null) {
        syncExternalEmergencyStops();
        if (reconcileRequired) {
            throw fail('reconcile_required', 'Startup nonterminal leases or emergency stops must be reconciled before starting new runs.');
        }
        const scenario = await catalog.getScenario(args.scenarioId);
        if (!scenario) {
            throw fail('unknown_scenario', `Unknown scenario "${args.scenarioId}".`);
        }
        if (typeof scenario.predicate !== 'string' && typeof scenario.completionPredicate !== 'string' && !scenario.predicate) {
            throw fail('invalid_scenario', `Scenario "${args.scenarioId}" lacks a completion predicate.`);
        }
        const allowedModes = Array.isArray(scenario.allowedModes) ? scenario.allowedModes : [scenario.mode];
        if (!allowedModes.includes('live') && !allowedModes.includes('both')) {
            throw fail('unsupported_live_scenario', `Scenario "${args.scenarioId}" is offline-only and cannot launch live.`);
        }
        const preset = normalizePreset(scenario, args.presetId);
        if (!preset) {
            throw fail('unknown_preset', `Unknown workload preset "${args.presetId}".`);
        }
        if (args.preSnapshot) {
            assertWithinByteLimit(args.preSnapshot, WORKLOAD_CEILINGS.summaryMaxBytes, 'preSnapshot');
        }

        const runId = createRunId();
        const challenge = createNonceHex(16);
        const nonce = createNonceHex(16);
        const templateId = scenario.templateId || null;
        let artifactDigest;
        if (templateId) {
            artifactDigest = materializeTemplate(templateId, { runId, nonce }).sha256;
        } else {
            artifactDigest = payloadDigest({
                scenarioId: args.scenarioId,
                presetId: args.presetId,
                workerKind: scenario.workerKind || 'resource',
                nonce,
            });
        }

        const isSeed = Boolean(scenario.isSeed || args.presetId === 'seed_only');
        if (isSeed && (!args.journalId || !args.setupGeneration)) {
            throw fail('recovery_journal_pending', 'A seed requires its verified setup journal and generation.');
        }
        if (!isSeed && (args.journalId !== undefined || args.setupGeneration !== undefined)) {
            throw fail('bad_request', 'Only the setup seed can name a journal.');
        }
        const actorInfo = identityOf(actor);
        const requestDigest = payloadDigest({
            actorId: actorInfo.id, suiteId, journalId: args.journalId ?? null, setupGeneration: args.setupGeneration ?? null,
            scenarioId: args.scenarioId,
            presetId: args.presetId,
            preSnapshot: args.preSnapshot ?? null,
        });

        syncExternalEmergencyStops();
        if (reconcileRequired) throw fail('reconcile_required', 'Recovery began while checking the request.');
        const allocated = store.allocateRun({
            runId,
            requestId: args.requestId,
            requestDigest,
            scenarioId: args.scenarioId,
            presetId: args.presetId,
            mode: 'live',
            keyClass: scenario.keyClass || 'fresh',
            lockKey: scenario.lockKey || (scenario.keyClass === 'shared' ? `shared:${args.scenarioId}` : null),
            generation,
            challenge,
            artifactDigest,
            templateId,
            nonce,
            actorId: actorInfo.id,
            preSnapshot: args.preSnapshot ?? null,
            isSeed,
            journalId: args.journalId ?? null,
            setupGeneration: args.setupGeneration ?? null,
            suiteId,
            timestamp: now(),
        });

        return {
            runId: allocated.run.runId,
            requestId: allocated.run.requestId,
            stage: allocated.run.stage,
            challenge: allocated.run.challenge,
            artifactDigest: allocated.run.artifactDigest,
            deduplicated: allocated.deduplicated,
        };
    }

    async function handleSuiteStart(args, actor) {
        syncExternalEmergencyStops();
        if (reconcileRequired) {
            throw fail('reconcile_required', 'Startup nonterminal leases or emergency stops must be reconciled before reserving suites.');
        }
        for (const scenarioId of args.scenarioIds) {
            const scenario = await catalog.getScenario(scenarioId);
            if (!scenario) throw fail('unknown_scenario', `Unknown scenario "${scenarioId}".`);
            const allowedModes = Array.isArray(scenario.allowedModes) ? scenario.allowedModes : [scenario.mode];
            if (scenario.isSeed || !scenario.presets?.some(p => p.id.startsWith('live-'))
                || (!allowedModes.includes('live') && !allowedModes.includes('both'))) {
                throw fail('unsupported_live_scenario', `Scenario "${scenarioId}" cannot run live in a suite.`);
            }
        }
        const actorInfo = identityOf(actor);
        const suiteId = `s_${createNonceHex(8)}`;
        const requestDigest = payloadDigest({
            actorId: actorInfo.id,
            suiteMode: args.suiteMode,
            scenarioIds: args.scenarioIds,
            preSnapshot: args.preSnapshot ?? null,
        });
        syncExternalEmergencyStops();
        if (reconcileRequired) throw fail('reconcile_required', 'Recovery began while checking the suite.');
        const reservation = store.reserveSuite({
            suiteId,
            requestId: args.requestId,
            requestDigest,
            suiteMode: args.suiteMode,
            scenarioIds: args.scenarioIds,
            actorId: actorInfo.id,
            timestamp: now(),
        });
        if (!reservation.deduplicated) await advanceSuite();
        const suite = store.listSuites({ suiteId: reservation.suite.suiteId })[0];
        return { ...reservation, suiteId: suite.suiteId, suite };
    }

    let advancing = null;
    function advanceSuite() {
        if (advancing) return advancing;
        advancing = scheduleNextCase().finally(() => { advancing = null; });
        return advancing;
    }

    async function scheduleNextCase() {
        const suite = store.activeSuite();
        if (!suite) return;
        const { suiteId, scenarioIds, runIds, suiteMode, currentIndex } = suite;
        const reversed = [...scenarioIds].reverse();
        const order = suiteMode === 'reverse' ? reversed
            : suiteMode === 'repeat' ? [...scenarioIds, ...scenarioIds]
                : suiteMode === 'full' ? [...scenarioIds, ...scenarioIds, ...reversed] : scenarioIds;
        if (reconcileRequired) return store.finishSuite(suite, 'interrupted', 'recovery_required');
        if (currentIndex > 0) {
            const last = store.getRun(runIds.at(-1));
            if (last && !store.isTerminalStage(last.stage)) return;
            if (!last || !last.reconciled || last.cleanupState !== 'cleaned' || last.stage !== 'Completed'
                || !['DETECTED', 'CONTROL_CONFIRMED'].includes(last.verdict) || last.verdictDetail?.assertionsPassed !== true) {
                return store.finishSuite(suite, 'incomplete', 'case_incomplete');
            }
        }
        if (currentIndex === order.length) return store.finishSuite(suite, 'completed', 'all_cases_verified');
        const scenarioId = order[currentIndex];
        try {
            const scenario = await catalog.getScenario(scenarioId);
            const preset = scenario?.presets?.find(item => item.id.startsWith('live-'));
            if (!preset) throw fail('unknown_preset', 'A suite case needs a live preset.');
            // Each case only reserves a request. Its own driver grant and evidence remain mandatory.
            await handleRunStart({
                requestId: 'suite.' + suiteId + '.' + currentIndex,
                scenarioId, presetId: preset.id,
            }, { user: { id: suite.actorId } }, suiteId);
        } catch (error) {
            if (store.activeSuite()?.suiteId === suiteId) store.finishSuite(suite, 'interrupted', error.code || 'reservation_failed');
            throw error;
        }
    }

    async function handleRunAdmit(args, actor) {
        syncExternalEmergencyStops();
        if (reconcileRequired) {
            throw fail('reconcile_required', 'Reconciliation is required before admitting runs.');
        }
        const run = store.getRun(args.runId);
        if (!run) throw fail('run_not_found', `Unknown run "${args.runId}".`);
        if (run.stage !== 'Requested') {
            throw fail('invalid_run_stage', `Run "${args.runId}" is in stage "${run.stage}" and cannot be admitted.`);
        }

        const currentNow = now();
        if (currentNow - run.createdAt >= admitDeadlineMs) {
            expireRequest(run, currentNow);
            throw fail('admit_deadline_expired', 'The admission deadline has elapsed.');
        }

        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.grant, signature: args.signature, keyState, label: 'admission grant' });

        const grant = args.grant;
        if (grant.runId !== run.runId) throw fail('grant_mismatch', 'Grant runId mismatch.');
        if (grant.challenge !== run.challenge) throw fail('challenge_mismatch', 'Grant challenge mismatch.');
        if (grant.scenarioId !== run.scenarioId) throw fail('grant_mismatch', 'Grant scenarioId mismatch.');
        if (grant.presetId !== run.presetId) throw fail('grant_mismatch', 'Grant presetId mismatch.');
        if (grant.artifactDigest !== run.artifactDigest) throw fail('grant_mismatch', 'Grant artifactDigest mismatch.');
        if (grant.workspaceMode !== 'disposable-test') throw fail('workspace_mode_mismatch', 'Grant workspaceMode must be disposable-test.');
        if (grant.guardAuthorized !== true) throw fail('guard_unauthorized', 'Independent guard authorization is false or missing.');
        const reqActorId = String(grant.requestingActorId || grant.actorId || '').trim();
        if (!reqActorId || reqActorId !== run.actorId) {
            throw fail('actor_mismatch', 'Grant requestingActorId does not match the run requestor.');
        }
        if (typeof grant.baselineDigest !== 'string' || grant.baselineDigest.trim() === '') {
            throw fail('missing_baseline_digest', 'Grant baselineDigest is required.');
        }
        if (!grant.limits || typeof grant.limits !== 'object' || Array.isArray(grant.limits)) {
            throw fail('missing_limits', 'Grant limits binding is required.');
        }
        const limitCpus = Number(grant.limits.cpus);
        const limitMemoryMib = Number(grant.limits.memoryMib);
        const limitChildPids = Number(grant.limits.maxChildPids);
        const limitDurationSeconds = Number(grant.limits.durationSeconds);
        if (
            !Number.isFinite(limitCpus) || limitCpus <= 0
            || !Number.isFinite(limitMemoryMib) || limitMemoryMib <= 0
            || !Number.isSafeInteger(limitChildPids) || limitChildPids <= 0
            || !Number.isFinite(limitDurationSeconds) || limitDurationSeconds <= 0
        ) {
            throw fail('invalid_limits', 'Grant limits must contain positive finite cpus, memoryMib, durationSeconds, and integer maxChildPids.');
        }
        if (limitCpus > WORKLOAD_CEILINGS.cpus
            || limitMemoryMib > WORKLOAD_CEILINGS.memoryMib
            || limitChildPids > WORKLOAD_CEILINGS.maxChildPids
            || limitDurationSeconds > WORKLOAD_CEILINGS.maxDurationSeconds) {
            throw fail('limits_exceeded', 'Grant limits exceed probe workload ceilings.');
        }
        verifyFixtureBinding(grant);

        const replay = verifyReplayAndExpiry(grant, 'admit_grant', run.runId);
        const scenario = await catalog.getScenario(run.scenarioId);
        const preset = normalizePreset(scenario, run.presetId);
        if (!preset) {
            throw fail('unknown_preset', `Unknown workload preset "${run.presetId}".`);
        }
        runCgroupAndStorageChecks(preset);

        const actorInfo = identityOf(actor);
        const grantJson = store.serializeBounded(grant, 'grant');
        if (preset.cpus > limitCpus || preset.memoryMib > limitMemoryMib
            || preset.durationSeconds > limitDurationSeconds || preset.maxChildPids > limitChildPids) {
            throw fail('limits_exceeded', 'Grant does not cover the selected preset.');
        }
        syncExternalEmergencyStops();
        if (reconcileRequired || now() >= replay.expiresAt || now() - run.createdAt >= admitDeadlineMs) {
            throw fail('admission_expired', 'Admission expired or was cancelled during preflight.');
        }

        store.commitWithAudit(() => {
            if (store.getRun(run.runId)?.stage !== 'Requested') throw fail('invalid_run_stage', 'The run is no longer waiting for admission.');
            if (run.isSeed) {
                const journal = store.getPendingJournals().find(item => item.journalId === run.journalId);
                if (!journal || journal.seedRunId !== run.runId || journal.state !== 'temporary-verified'
                    || journal.actorId !== actorInfo.id) throw fail('journal_state_mismatch', 'The seed is no longer authorized.');
            }
            store.consumeNonce(replay.nonceKey, 'admit_grant', run.runId, replay.expiresAt, currentNow);
            store.db.prepare(`
                UPDATE runs
                SET stage = 'Admitted', authorizer_id = ?, grant_json = ?, admitted_at = ?, last_heartbeat_at = ?, updated_at = ?
                WHERE run_id = ? AND stage = 'Requested'
            `).run(actorInfo.id, grantJson, currentNow, currentNow, currentNow, run.runId);
        }, {
            at: currentNow,
            op: 'security_probe_run_admit',
            initiatorId: actorInfo.id,
            authorizerId: String(grant.driverActorId || actorInfo.id),
            requestId: run.requestId,
            runId: run.runId,
            priorState: 'Requested',
            nextState: 'Admitted',
            reason: 'admitted',
            outcome: 'ok',
        });

        const updatedRun = store.getRun(run.runId);
        let launchResult = null;
        try {
            if (typeof onAdmitted === 'function') {
                launchResult = await onAdmitted({ run: updatedRun, grant, scenario, preset });
            } else if (env[SUPERVISOR_SOCKET_ENV] && lifecycleSecret) {
                const reply = await callIpc(env[SUPERVISOR_SOCKET_ENV], {
                    id: `runner-launch-${updatedRun.runId}`,
                    op: 'launch_request',
                    args: { run: updatedRun, grant, scenario, preset },
                }, { secret: lifecycleSecret, timeoutMs: 10_000 });
                launchResult = reply?.ok === true ? reply.result : null;
            }

            if (!launchResult || typeof launchResult.released !== 'boolean') {
                throw fail('launch_unconfirmed', 'The launch owner did not confirm release.');
            }
        } catch (error) {
            // A lost reply can mean the child already exists. Keep its slot until recovery.
            reconcileRequired = true;
            await drainReaperBestEffort({ runId: run.runId, reason: 'launch_unconfirmed' }).catch(() => {});
            throw error;
        }

        if (!launchResult.released) {
            const cancelNow = now();
            const cleanupPending = launchResult.registered && store.getRun(run.runId)?.cleanupState !== 'cleaned';
            store.commitWithAudit(() => {
                store.db.prepare(`
                    UPDATE runs SET stage = 'Cancelled', verdict = 'CANCELLED', cleanup_state = ?, finished_at = ?, reconciled = ?, updated_at = ?
                    WHERE run_id = ?
                `).run(
                    cleanupPending ? 'finishing' : 'cleaned',
                    cancelNow,
                    cleanupPending ? 0 : 1,
                    cancelNow,
                    updatedRun.runId,
                );
                if (!cleanupPending) {
                    store.releaseLocksForRun(updatedRun.runId);
                }
            }, {
                at: cancelNow,
                op: 'security_probe_run_admit',
                initiatorId: actorInfo.id,
                runId: updatedRun.runId,
                priorState: 'Admitted',
                nextState: 'Cancelled',
                reason: String(launchResult.reason || 'launch_not_released'),
                outcome: 'cancelled',
            });
            return {
                runId: updatedRun.runId,
                stage: 'Cancelled',
                admittedAt: updatedRun.admittedAt,
                released: false,
                reason: launchResult.reason || 'launch_not_released',
            };
        }

        return { runId: updatedRun.runId, stage: updatedRun.stage, admittedAt: updatedRun.admittedAt, released: true };
    }

    async function handleHeartbeat(args, actor) {
        const run = store.getRun(args.runId);
        if (!run) throw fail('run_not_found', `Unknown run "${args.runId}".`);
        if (store.isTerminalStage(run.stage)) {
            throw fail('invalid_run_stage', `Run "${run.runId}" is already terminal (${run.stage}).`);
        }

        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.heartbeat, signature: args.signature, keyState, label: 'heartbeat' });

        const hb = args.heartbeat;
        if (hb.runId !== run.runId) throw fail('heartbeat_mismatch', 'Heartbeat runId mismatch.');
        verifyFixtureBinding(hb);
        const replay = verifyReplayAndExpiry(hb, 'heartbeat', run.runId);
        const currentNow = now();

        if (run.stage === 'Requested') throw fail('invalid_run_stage', 'The run has not been admitted.');
        if (deliveryExpired(run, currentNow)) {
            await sweepExpiredHeartbeats();
            return { runId: run.runId, alive: false, verdict: 'INCONCLUSIVE' };
        }

        store.commitWithAudit(() => {
            store.consumeNonce(replay.nonceKey, 'heartbeat', run.runId, replay.expiresAt, currentNow);
            store.db.prepare('UPDATE runs SET last_heartbeat_at = ?, updated_at = ? WHERE run_id = ?')
                .run(currentNow, currentNow, run.runId);
        }, {
            at: currentNow,
            op: 'security_probe_run_heartbeat',
            initiatorId: identityOf(actor).id,
            runId: run.runId,
            priorState: run.stage,
            nextState: run.stage,
            reason: 'heartbeat',
            outcome: 'ok',
        });

        return { runId: run.runId, alive: true, lastHeartbeatAt: currentNow };
    }

    async function handleEvaluate(args, actor) {
        const run = store.getRun(args.runId);
        if (!run) throw fail('run_not_found', `Unknown run "${args.runId}".`);
        const actorInfo = identityOf(actor);
        const currentNow = now();

        if (args.postSnapshot) {
            assertWithinByteLimit(args.postSnapshot, WORKLOAD_CEILINGS.summaryMaxBytes, 'postSnapshot');
        }
        if (args.evidenceEnvelope) {
            assertWithinByteLimit(args.evidenceEnvelope, WORKLOAD_CEILINGS.summaryMaxBytes, 'evidenceEnvelope');
        }

        // Browser diagnostic snapshot alone NEVER admits, evaluates, or settles a live run!
        if (!args.evidenceEnvelope) {
            if (!args.postSnapshot) {
                throw fail('bad_request', 'Evaluate requires either evidenceEnvelope or postSnapshot.');
            }
            const snapJson = store.serializeBounded(args.postSnapshot, 'postSnapshot');
            store.commitWithAudit(() => {
                store.db.prepare('UPDATE runs SET post_snapshot_json = ?, updated_at = ? WHERE run_id = ?')
                    .run(snapJson, currentNow, run.runId);
            }, {
                at: currentNow,
                op: 'security_probe_run_evaluate',
                initiatorId: actorInfo.id,
                runId: run.runId,
                priorState: run.stage,
                nextState: run.stage,
                reason: 'browser_diagnostic_snapshot_only',
                outcome: 'diagnostic_recorded',
            });
            return {
                runId: run.runId,
                stage: run.stage,
                verdict: run.verdict,
                verified: false,
                diagnosticOnly: true,
            };
        }

        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.evidenceEnvelope, signature: args.signature, keyState, label: 'evidenceEnvelope' });
        const envPayload = args.evidenceEnvelope;
        if (envPayload.runId !== run.runId) {
            throw fail('evidence_mismatch', 'Evidence envelope runId does not match.');
        }
        verifyFixtureBinding(envPayload);
        const replay = verifyReplayAndExpiry(envPayload, 'evidence', run.runId);

        if (store.db.prepare('SELECT 1 FROM nonces WHERE nonce_key = ?').get(replay.nonceKey)) {
            throw fail('replay_detected', 'This evidence envelope has already been consumed.');
        }
        if (run.stage !== 'Awaiting evidence' || !run.grant || run.startedAt === null
            || run.releasedAt === null || run.measuredAt === null || run.cleanupState !== 'cleaned') {
            throw fail('invalid_run_stage', 'Only a released, measured and cleaned run may receive a verdict.');
        }
        if (envPayload.requestId !== run.requestId || envPayload.scenarioId !== run.scenarioId
            || envPayload.actorId !== run.actorId || envPayload.presetId !== run.presetId
            || envPayload.baseline?.digest !== run.grant.baselineDigest
            || envPayload.interval?.actualLaunchAt !== run.startedAt
            || envPayload.interval?.workReleasedAt !== run.releasedAt
            || envPayload.interval?.measuredAt !== run.measuredAt) {
            throw fail('evidence_mismatch', 'The evidence does not describe the admitted run and baseline.');
        }
        if (deliveryExpired(run, currentNow)) {
            await sweepExpiredHeartbeats();
            return { runId: run.runId, stage: 'Completed', verdict: 'INCONCLUSIVE', verified: false };
        }

        const scenario = await catalog.getScenario(run.scenarioId);
        const adaptedInput = adaptEvidenceEnvelopeForVerifier(envPayload, run);
        const verification = await verifier.verifyRun({
            ...adaptedInput,
            scenario,
            sourceMode: 'live',
            trustLevel: 'verified-driver',
            launch: {
                ...adaptedInput.launch,
                launched: Boolean(run.startedAt),
                released: Boolean(run.releasedAt),
                actualLaunchAt: run.startedAt,
                workReleasedAt: run.releasedAt,
                exitedAt: run.measuredAt,
                ...(run.templateId && run.artifactDigest ? { expectedSha256: run.artifactDigest } : {}),
            },
            cleanup: {
                verified: run.cleanupState === 'cleaned',
                pending: run.cleanupState !== 'cleaned' && run.cleanupState !== 'none',
            },
            run,
            evidence: envPayload,
            measurements: run.measurements,
        });
        const verdict = String(verification?.verdict || 'INCONCLUSIVE');
        const evidenceJson = store.serializeBounded(envPayload, 'evidence');
        const detailJson = store.serializeBounded(verification, 'verdictDetail');
        const postJson = args.postSnapshot ? store.serializeBounded(args.postSnapshot, 'postSnapshot') : null;

        store.commitWithAudit(() => {
            const latest = store.getRun(run.runId);
            if (latest?.stage !== 'Awaiting evidence' || latest.cleanupState !== 'cleaned'
                || replay.expiresAt <= now() || deliveryExpired(latest, now())) {
                throw fail('invalid_run_stage', 'The evidence window closed before the decision committed.');
            }
            store.consumeNonce(replay.nonceKey, 'evidence', run.runId, replay.expiresAt, currentNow);
            store.db.prepare(`
                UPDATE runs
                SET stage = 'Completed',
                    verdict = ?,
                    evidence_json = ?,
                    verdict_detail_json = ?,
                    post_snapshot_json = COALESCE(?, post_snapshot_json),
                    reconciled = CASE WHEN cleanup_state IN ('cleaned', 'none') THEN 1 ELSE reconciled END,
                    finished_at = ?,
                    updated_at = ?
                WHERE run_id = ?
            `).run(verdict, evidenceJson, detailJson, postJson, currentNow, currentNow, run.runId);
            if (run.cleanupState === 'cleaned' || run.cleanupState === 'none') {
                store.releaseLocksForRun(run.runId);
            }
        }, {
            at: currentNow,
            op: 'security_probe_run_evaluate',
            initiatorId: actorInfo.id,
            runId: run.runId,
            priorState: run.stage,
            nextState: 'Completed',
            reason: 'verified_evaluation',
            outcome: verdict,
        });

        const updated = store.getRun(run.runId);
        return {
            runId: updated.runId,
            stage: updated.stage,
            verdict: updated.verdict,
            verified: true,
            detail: updated.verdictDetail,
        };
    }

    async function handleStopAll(args, actor) {
        const currentNow = now();
        const actorInfo = identityOf(actor);
        const stopId = `stop_${createNonceHex(8)}`;
        const reason = args.reason || 'administrator_stop_all';

        try { store.commitWithAudit(() => {
            store.db.prepare(`
                INSERT INTO emergency_stops (stop_id, request_id, actor_id, reason, generation, source, reconciled, created_at)
                VALUES (?, ?, ?, ?, ?, 'runner', 0, ?)
            `).run(stopId, args.requestId ?? null, actorInfo.id, reason, generation, currentNow);

            store.db.prepare("UPDATE suites SET state = 'cancelled', updated_at = ? WHERE state IN ('queued','running')").run(currentNow);
            store.db.prepare("UPDATE runs SET cleanup_state = 'none' WHERE stage = 'Requested' AND cleanup_state = 'pending'").run();
            const cleanCancelRuns = store.db.prepare(`
                SELECT run_id FROM runs
                WHERE stage NOT IN ('Completed', 'Cancelled', 'Error', 'NotRun')
                  AND cleanup_state IN ('cleaned', 'none')
            `).all();

            store.db.prepare(`
                UPDATE runs
                SET stage = 'Cancelled',
                    verdict = COALESCE(verdict, 'CANCELLED'),
                    finished_at = COALESCE(finished_at, ?),
                    reconciled = CASE WHEN cleanup_state IN ('cleaned', 'none') THEN 1 ELSE reconciled END,
                    updated_at = ?
                WHERE stage NOT IN ('Completed', 'Cancelled', 'Error', 'NotRun')
            `).run(currentNow, currentNow);

            for (const row of cleanCancelRuns) {
                const openLease = store.db.prepare("SELECT run_id FROM leases WHERE run_id = ? AND state != 'cleaned'").get(row.run_id);
                if (!openLease) {
                    store.releaseLocksForRun(row.run_id);
                }
            }
        }, {
            at: currentNow,
            op: 'security_probe_stop_all',
            initiatorId: actorInfo.id,
            requestId: args.requestId ?? null,
            priorState: 'active_or_queued',
            nextState: 'Cancelled',
            reason,
            outcome: 'accepted',
            detail: { stopId },
        }); } catch (error) {
            reconcileRequired = true;
            let drainResult = null;
            try {
                if (env[SUPERVISOR_SOCKET_ENV] && lifecycleSecret) {
                    const reply = await callIpc(env[SUPERVISOR_SOCKET_ENV], { id: `runner-stop-failed-${stopId}`, op: 'emergency_stop_after_audit_failure', args: { stopId, actorId: actorInfo.id, reason, requestId: args.requestId ?? null } }, { secret: lifecycleSecret, timeoutMs: 5000 });
                    drainResult = reply?.result ?? null;
                } else {
                    drainResult = await drainReaperBestEffort({ stopId, reason });
                }
            } catch { /* Cleanup outcome remains unknown. */ }
            if (drainResult?.auditRecorded !== true) unrecordedStop = true;
            return { stopId, accepted: true, cancellationAccepted: true, cleanupVerified: false, outcome: 'unknown', auditRecorded: false, drainResult };
        }
        reconcileRequired = true;

        const drainResult = await drainReaperBestEffort({ stopId, reason, requestId: args.requestId ?? null });
        const cleanupVerified = Boolean(drainResult?.ok === true && drainResult.unresolvedCount === 0
            && store.listLeases({ nonterminalOnly: true }).length === 0
            && !store.db.prepare("SELECT 1 FROM runs WHERE cleanup_state NOT IN ('none','cleaned')").get());
        return {
            stopId,
            accepted: true,
            cancellationAccepted: true,
            cleanupVerified,
            drainResult,
        };
    }

    const { handleJournalBegin, handleJournalMark } = createJournalHandlers({
        store, now, currentKeyState, verifyFixtureBinding, verifyReplayAndExpiry,
        assertReady() {
            syncExternalEmergencyStops();
            if (reconcileRequired) throw fail('reconcile_required', 'Finish recovery before setup.');
            if (store.activeSuite()) throw fail('conflict_active_probe', 'A suite is still active.');
        },
    });

    async function handleReconcile(args, actor) {
        if (unrecordedStop) throw fail('stop_audit_unavailable', 'Emergency stop evidence is unavailable; recovery remains blocked.');
        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.reconciliation, signature: args.signature, keyState, label: 'reconciliation' });
        const rec = args.reconciliation;
        verifyFixtureBinding(rec);
        if (rec.targetType === 'setup_journal' || rec.journals?.length) {
            throw fail('journal_recovery_required', 'Use the authorized setup journal recovery with verified readback.');
        }
        const replay = verifyReplayAndExpiry(rec, 'reconcile', null);
        const currentNow = now();
        const actorInfo = identityOf(actor);
        syncExternalEmergencyStops();
        const target = rec.targetId;
        const lease = rec.targetType === 'run_lease' && RUN_ID_PATTERN.test(target)
            && Array.isArray(rec.resolvedLeases) && rec.resolvedLeases.length === 1
            && rec.resolvedLeases[0]?.runId === target && rec.resolvedLeases[0].dirsVerifiedRemoved === true;
        const stop = rec.targetType === 'emergency_stop' && typeof target === 'string' && target.length > 0
            && Array.isArray(rec.stopIds) && rec.stopIds.length === 1 && rec.stopIds[0] === target;
        if (!lease && !stop) throw fail('invalid_recovery_target', 'Specify a single verified lease or exact emergency stop.');
        if (!reconcileRequired && (store.activeSuite() || store.db.prepare("SELECT 1 FROM runs WHERE stage NOT IN ('Completed','Cancelled','Error','NotRun')").get())) {
            throw fail('conflict_active_probe', 'Generic recovery cannot retire active workloads.');
        }
        const summary = store.commitWithAudit(() => {
            store.consumeNonce(replay.nonceKey, 'reconcile', null, replay.expiresAt, currentNow);
            const reconciledLeases = [];
            const reconciledStops = [];
            if (stop) {
                const updated = store.db.prepare('UPDATE emergency_stops SET reconciled = 1, reconciled_at = ? WHERE stop_id = ?')
                    .run(currentNow, target);
                if (!updated.changes) throw fail('stop_not_found', 'No matching emergency stop.');
                reconciledStops.push(target);
            } else {
                const recovered = store.db.prepare("UPDATE leases SET state = 'cleaned', reason = 'driver_reconciled', updated_at = ? WHERE run_id = ?")
                    .run(currentNow, target);
                const run = store.getRun(target);
                if (!run && !recovered.changes) throw fail('lease_not_found', 'No matching lease or interrupted request.');
                if (run) {
                    store.db.prepare(`
                        UPDATE runs SET cleanup_state = 'cleaned',
                          stage = CASE WHEN stage IN ('Completed','Cancelled','Error','NotRun') THEN stage ELSE 'Cancelled' END,
                          verdict = COALESCE(verdict, 'CANCELLED'), reconciled = 1, finished_at = COALESCE(finished_at, ?), updated_at = ?
                        WHERE run_id = ?
                    `).run(currentNow, currentNow, target);
                }
                store.releaseLocksForRun(target);
                reconciledLeases.push(target);
            }

            // Release any stale workload locks whose owner run is already terminal and cleaned with no open lease.
            const heldLocks = store.db.prepare('SELECT DISTINCT owner_run_id FROM locks').all();
            for (const lockRow of heldLocks) {
                const ownerRun = store.db.prepare('SELECT run_id, stage, cleanup_state, reconciled FROM runs WHERE run_id = ?').get(lockRow.owner_run_id);
                const openLease = store.db.prepare("SELECT run_id FROM leases WHERE run_id = ? AND state != 'cleaned'").get(lockRow.owner_run_id);
                if (
                    !openLease
                    && (!ownerRun || (store.isTerminalStage(ownerRun.stage) && (ownerRun.cleanup_state === 'cleaned' || ownerRun.cleanup_state === 'none')))
                ) {
                    if (ownerRun && !ownerRun.reconciled) {
                        store.db.prepare('UPDATE runs SET reconciled = 1, updated_at = ? WHERE run_id = ?')
                            .run(currentNow, ownerRun.run_id);
                    }
                    store.releaseLocksForRun(lockRow.owner_run_id);
                }
            }

            const remainingLeases = store.db.prepare("SELECT COUNT(*) AS c FROM leases WHERE state != 'cleaned'").get().c;
            const remainingStops = store.db.prepare('SELECT COUNT(*) AS c FROM emergency_stops WHERE reconciled = 0').get().c;
            const remainingRuns = store.db.prepare("SELECT COUNT(*) AS c FROM runs WHERE stage NOT IN ('Completed','Cancelled','Error','NotRun')").get().c;
            const remainingJournals = store.db.prepare("SELECT COUNT(*) AS c FROM journals WHERE state IN ('active-setup', 'temporary-verified', 'restore-pending', 'recovery-pending')").get().c;
            const cleared = remainingLeases === 0 && remainingStops === 0 && remainingRuns === 0;
            return {
                __result: { acknowledged: true, reconciledLeases, reconciledStops, cleared, remainingLeases, remainingStops, remainingRuns, remainingJournals },
                __audit: {
                    at: currentNow,
                    op: 'security_probe_reconcile',
                    initiatorId: actorInfo.id,
                    authorizerId: String(rec.driverActorId || actorInfo.id),
                    priorState: 'reconcile_required',
                    nextState: cleared ? 'reconciled' : 'reconcile_required',
                    reason: String(rec.reason || 'startup_reconcile'),
                    outcome: cleared ? 'cleared' : 'partial',
                    detail: { reconciledLeases, reconciledStops, remainingLeases, remainingStops },
                },
            };
        });

        reconcileRequired = !summary.cleared;
        return summary;
    }

    async function handleLifecycle(op, args, meta) {
        if (!LIFECYCLE_OPS.has(op)) {
            throw fail('bad_request', `Unknown lifecycle operation "${op}".`);
        }
        const runId = assertRunId(args?.runId || meta?.runId);
        if (meta?.runId && meta.runId !== runId) {
            throw fail('lifecycle_mismatch', 'Lifecycle meta.runId does not match args.runId.');
        }
        if (Number(meta?.generation) !== Number(generation)) {
            throw fail('generation_mismatch', `Lifecycle generation mismatch (expected ${generation}, got ${meta?.generation}).`);
        }
        const seq = Number(meta?.sequence);
        const prevSeq = lastLifecycleSeq.get(runId) || 0;
        if (!Number.isSafeInteger(seq) || seq <= prevSeq) {
            throw fail('sequence_violation', `Lifecycle sequence ${seq} is not strictly greater than ${prevSeq}.`);
        }
        lastLifecycleSeq.set(runId, seq);

        const currentNow = now();
        const run = store.getRun(runId);
        if (!run) throw fail('run_not_found', `Unknown run "${runId}" in lifecycle event.`);

        store.commitWithAudit(() => {
            if (op === 'lease_registered') {
                store.db.prepare(`
                    INSERT INTO leases (run_id, generation, sequence, state, root_pid, root_start_time, dirs_json, updated_at)
                    VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        sequence = excluded.sequence,
                        state = 'active',
                        root_pid = excluded.root_pid,
                        root_start_time = excluded.root_start_time,
                        dirs_json = excluded.dirs_json,
                        updated_at = excluded.updated_at
                `).run(
                    runId,
                    generation,
                    seq,
                    args.pid ?? null,
                    args.startTime ?? null,
                    JSON.stringify(args.dirs || []),
                    currentNow,
                );
                store.db.prepare(`
                    UPDATE runs
                    SET stage = CASE WHEN stage = 'Admitted' THEN 'Starting' ELSE stage END,
                        cleanup_state = 'active',
                        started_at = COALESCE(started_at, ?),
                        updated_at = ?
                    WHERE run_id = ?
                `).run(currentNow, currentNow, runId);
            } else if (op === 'lease_released') {
                store.db.prepare('UPDATE leases SET sequence = ?, updated_at = ? WHERE run_id = ?')
                    .run(seq, currentNow, runId);
                store.db.prepare(`
                    UPDATE runs
                    SET stage = CASE WHEN stage IN ('Admitted', 'Starting') THEN 'Running' ELSE stage END,
                        released_at = COALESCE(released_at, ?),
                        updated_at = ?
                    WHERE run_id = ?
                `).run(args.releasedAt || currentNow, currentNow, runId);
            } else if (op === 'lease_measured') {
                const measurementsJson = store.serializeBounded({
                    measurements: args.measurements ?? null,
                    telemetry: args.telemetry ?? null,
                    released: Boolean(args.released),
                    exitCode: args.exitCode ?? null,
                    exitSignal: args.exitSignal ?? null,
                }, 'measurements');
                store.db.prepare('UPDATE leases SET sequence = ?, state = ?, measurements_json = ?, updated_at = ? WHERE run_id = ?')
                    .run(seq, 'finishing', measurementsJson, currentNow, runId);
                store.db.prepare(`
                    UPDATE runs
                    SET stage = CASE WHEN stage IN ('Starting', 'Running', 'Admitted') THEN 'Awaiting evidence' ELSE stage END,
                        cleanup_state = 'finishing',
                        measurements_json = ?,
                        measured_at = COALESCE(measured_at, ?),
                        evidence_deadline_at = COALESCE(evidence_deadline_at, ?),
                        updated_at = ?
                    WHERE run_id = ?
                `).run(measurementsJson, currentNow, currentNow + evidenceWindowMs, currentNow, runId);
            } else if (op === 'lease_cleaned') {
                store.db.prepare("UPDATE leases SET sequence = ?, state = 'cleaned', reason = ?, updated_at = ? WHERE run_id = ?")
                    .run(seq, String(args.reason || 'cleaned'), currentNow, runId);
                store.db.prepare(`
                    UPDATE runs
                    SET cleanup_state = 'cleaned',
                        reconciled = CASE WHEN stage IN ('Completed','Cancelled','Error','NotRun') THEN 1 ELSE reconciled END,
                        updated_at = ?
                    WHERE run_id = ?
                `).run(currentNow, runId);
                const failedWork = args.released && (args.reason !== 'worker_completed'
                    || run.measurements?.telemetry?.some(event => event.event === 'worker_error'
                        || event.metrics?.targetReached === false));
                if (store.isTerminalStage(run.stage) || !args.released || failedWork) {
                    if (!store.isTerminalStage(run.stage)) {
                        const outcome = failedWork ? ['Error', 'ERROR'] : ['Cancelled', 'CANCELLED'];
                        store.db.prepare(`
                            UPDATE runs SET stage = ?, verdict = ?, verdict_detail_json = ?,
                                reconciled = 1, finished_at = ? WHERE run_id = ?
                        `).run(...outcome, JSON.stringify({ reason: args.reason || 'incomplete_workload' }), currentNow, runId);
                    }
                    store.releaseLocksForRun(runId);
                }
            } else if (op === 'lease_failed') {
                store.db.prepare("UPDATE leases SET sequence = ?, state = 'unresolved', reason = ?, updated_at = ? WHERE run_id = ?")
                    .run(seq, String(args.reason || 'lease_failed'), currentNow, runId);
                store.db.prepare(`
                    UPDATE runs
                    SET cleanup_state = 'unresolved',
                        stage = CASE WHEN stage IN ('Completed','Cancelled','Error','NotRun') THEN stage ELSE 'Error' END,
                        verdict = COALESCE(verdict, 'ERROR'),
                        reconciled = 0,
                        updated_at = ?
                    WHERE run_id = ?
                `).run(currentNow, runId);
                reconcileRequired = true;
            }
        }, {
            at: currentNow,
            op,
            initiatorId: 'system:reaper',
            runId,
            priorState: run.stage,
            nextState: op,
            reason: String(args.reason || op),
            outcome: 'ok',
        });

        return { ok: true, runId, sequence: seq };
    }

    async function dispatch({ op, args, actor, access, meta }) {
        if (access === 'lifecycle') {
            if (op === 'runner_ping') return { ok: true, generation, bootId };
            return handleLifecycle(op, args, meta);
        }
        if (access !== 'admin') {
            throw fail('access_denied', 'Invalid IPC caller class.');
        }

        // Reject lifecycle operations from admin channel and enforce tool allowlist + mode + admin identity.
        if (LIFECYCLE_OPS.has(op)) {
            throw fail('access_denied', 'Lifecycle operations are forbidden on the administrator channel.');
        }
        assertToolAllowedInMode(op, env);
        assertAdministrator(actor, op);
        const cleanArgs = validateToolArgs(op, args);

        if (op === 'security_probe_status') return handleStatus();
        if (op === 'security_probe_catalog') return handleCatalog(cleanArgs);
        if (op === 'security_probe_history') return handleHistory(cleanArgs);
        if (op === 'security_probe_run_start') return handleRunStart(cleanArgs, actor);
        if (op === 'security_probe_suite_start') return handleSuiteStart(cleanArgs, actor);
        if (op === 'security_probe_run_admit') return handleRunAdmit(cleanArgs, actor);
        if (op === 'security_probe_run_heartbeat') return handleHeartbeat(cleanArgs, actor);
        if (op === 'security_probe_run_evaluate') {
            const result = await handleEvaluate(cleanArgs, actor);
            if (result.verified) await advanceSuite();
            return result;
        }
        if (op === 'security_probe_stop_all') return handleStopAll(cleanArgs, actor);
        if (op === 'security_probe_journal_begin') return handleJournalBegin(cleanArgs, actor);
        if (op === 'security_probe_journal_mark') return handleJournalMark(cleanArgs, actor);
        if (op === 'security_probe_reconcile') return handleReconcile(cleanArgs, actor);

        throw fail('bad_request', `Unsupported operation "${op}".`);
    }

    const ipcServer = await startIpcServer({
        path: socketPath,
        secrets: {
            admin: adminSecret,
            lifecycle: lifecycleSecret,
        },
        dispatch,
    });

    const sweepIntervalMs = Math.min(2000, Math.max(250, Math.floor(heartbeatLossMs / 3)));
    const heartbeatSweepTimer = setInterval(() => {
        void sweepExpiredHeartbeats().catch(() => { reconcileRequired = true; });
    }, sweepIntervalMs);
    heartbeatSweepTimer.unref?.();

    return {
        socketPath: ipcServer.path,
        store,
        dispatch,
        sweepExpiredHeartbeats,
        get reconcileRequired() {
            return reconcileRequired;
        },
        async close() {
            clearInterval(heartbeatSweepTimer);
            await ipcServer.close();
            store.close();
        },
    };
}

async function main() {
    const runner = await startRunner();
    const shutdown = async () => {
        await runner.close();
        process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        process.stderr.write(`[securityProbeRunner] fatal: ${error?.message || error}\n`);
        process.exitCode = 1;
    });
}
