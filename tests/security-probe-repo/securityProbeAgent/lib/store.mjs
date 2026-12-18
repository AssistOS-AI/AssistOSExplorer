import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { fail } from './errors.mjs';
import { WORKLOAD_CEILINGS } from './limits.mjs';
import { assertWithinByteLimit, redactValue } from './redaction.mjs';

const MIB = 1024 * 1024;
const ACTIVE_WORKLOAD_LOCK = '__active_workload__';
const TERMINAL_STAGES = new Set(['Completed', 'Cancelled', 'Error', 'NotRun']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    request_id TEXT UNIQUE NOT NULL,
    request_digest TEXT NOT NULL,
    suite_id TEXT,
    scenario_id TEXT NOT NULL,
    preset_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    key_class TEXT NOT NULL,
    lock_key TEXT,
    stage TEXT NOT NULL,
    verdict TEXT,
    cleanup_state TEXT NOT NULL DEFAULT 'pending',
    reconciled INTEGER NOT NULL DEFAULT 0,
    is_seed INTEGER NOT NULL DEFAULT 0,
    journal_id TEXT,
    generation INTEGER NOT NULL,
    challenge TEXT NOT NULL,
    artifact_digest TEXT NOT NULL,
    template_id TEXT,
    nonce TEXT,
    actor_id TEXT NOT NULL,
    authorizer_id TEXT,
    pre_snapshot_json TEXT,
    post_snapshot_json TEXT,
    grant_json TEXT,
    evidence_json TEXT,
    measurements_json TEXT,
    verdict_detail_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    admitted_at INTEGER,
    started_at INTEGER,
    released_at INTEGER,
    measured_at INTEGER,
    finished_at INTEGER,
    last_heartbeat_at INTEGER,
    evidence_deadline_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_stage_idx ON runs (stage, created_at DESC);
CREATE INDEX IF NOT EXISTS runs_suite_idx ON runs (suite_id, created_at ASC);

CREATE TABLE IF NOT EXISTS suites (
    suite_id TEXT PRIMARY KEY,
    request_id TEXT UNIQUE NOT NULL,
    request_digest TEXT NOT NULL,
    suite_mode TEXT NOT NULL,
    scenario_ids_json TEXT NOT NULL,
    run_ids_json TEXT NOT NULL,
    current_index INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS locks (
    lock_key TEXT PRIMARY KEY,
    owner_run_id TEXT NOT NULL,
    lock_kind TEXT NOT NULL,
    acquired_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS nonces (
    nonce_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    run_id TEXT,
    used_at INTEGER NOT NULL,
    expires_at INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    op TEXT NOT NULL,
    initiator_id TEXT NOT NULL,
    authorizer_id TEXT,
    request_id TEXT,
    run_id TEXT,
    prior_state TEXT,
    next_state TEXT,
    reason TEXT,
    outcome TEXT NOT NULL,
    detail_json TEXT
);
CREATE INDEX IF NOT EXISTS audit_at_idx ON audit (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_run_idx ON audit (run_id, id DESC);

CREATE TABLE IF NOT EXISTS journals (
    journal_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    generation TEXT NOT NULL,
    workspace_id TEXT,
    box_id TEXT,
    actor_id TEXT NOT NULL,
    seed_used INTEGER NOT NULL DEFAULT 0,
    seed_run_id TEXT,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
    run_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    root_pid INTEGER,
    root_start_time INTEGER,
    dirs_json TEXT NOT NULL,
    measurements_json TEXT,
    reason TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS emergency_stops (
    stop_id TEXT PRIMARY KEY,
    request_id TEXT,
    actor_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    generation INTEGER,
    source TEXT NOT NULL,
    reconciled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    reconciled_at INTEGER
);
`;

function parseJson(text) {
    if (text === null || text === undefined || text === '') return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function serializeBounded(value, maxBytes, label) {
    if (value === null || value === undefined) return null;
    assertWithinByteLimit(value, maxBytes, label);
    const redacted = redactValue(value);
    const json = JSON.stringify(redacted);
    assertWithinByteLimit(json, maxBytes, label);
    return json;
}

function mapRunRow(row) {
    if (!row) return null;
    return {
        runId: row.run_id,
        requestId: row.request_id,
        requestDigest: row.request_digest,
        suiteId: row.suite_id,
        scenarioId: row.scenario_id,
        presetId: row.preset_id,
        mode: row.mode,
        keyClass: row.key_class,
        lockKey: row.lock_key,
        stage: row.stage,
        verdict: row.verdict,
        cleanupState: row.cleanup_state,
        reconciled: Boolean(row.reconciled),
        isSeed: Boolean(row.is_seed),
        journalId: row.journal_id,
        generation: row.generation,
        challenge: row.challenge,
        artifactDigest: row.artifact_digest,
        templateId: row.template_id,
        nonce: row.nonce,
        actorId: row.actor_id,
        authorizerId: row.authorizer_id,
        preSnapshot: parseJson(row.pre_snapshot_json),
        postSnapshot: parseJson(row.post_snapshot_json),
        grant: parseJson(row.grant_json),
        evidence: parseJson(row.evidence_json),
        measurements: parseJson(row.measurements_json),
        verdictDetail: parseJson(row.verdict_detail_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        admittedAt: row.admitted_at,
        startedAt: row.started_at,
        releasedAt: row.released_at,
        measuredAt: row.measured_at,
        finishedAt: row.finished_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        evidenceDeadlineAt: row.evidence_deadline_at,
    };
}

function mapLeaseRow(row) {
    if (!row) return null;
    return {
        runId: row.run_id,
        generation: row.generation,
        sequence: row.sequence,
        state: row.state,
        rootPid: row.root_pid,
        rootStartTime: row.root_start_time,
        dirs: parseJson(row.dirs_json) || [],
        measurements: parseJson(row.measurements_json),
        reason: row.reason,
        updatedAt: row.updated_at,
    };
}

function mapJournalRow(row) {
    if (!row) return null;
    return {
        journalId: row.journal_id,
        state: row.state,
        generation: row.generation,
        workspaceId: row.workspace_id,
        boxId: row.box_id,
        actorId: row.actor_id,
        seedUsed: Boolean(row.seed_used),
        seedRunId: row.seed_run_id,
        payload: parseJson(row.payload_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function fileSizeSafe(target) {
    try {
        const stat = fs.lstatSync(target);
        return stat.isFile() ? Number(stat.size || 0) : 0;
    } catch (error) {
        if (error?.code === 'ENOENT') return 0;
        return 0;
    }
}

export function openProbeStore({
    dbPath,
    maxDbBytes = WORKLOAD_CEILINGS.dbVolumeMib * MIB,
    reserveBytes = 2 * MIB,
    summaryMaxBytes = WORKLOAD_CEILINGS.summaryMaxBytes,
    maxCompletedRuns = WORKLOAD_CEILINGS.maxCompletedRuns,
    now = () => Date.now(),
} = {}) {
    if (!dbPath || typeof dbPath !== 'string') {
        throw new Error('openProbeStore requires a valid dbPath.');
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);

    let closed = false;

    function assertOpen() {
        if (closed) throw fail('store_closed', 'The probe SQLite store is closed.');
    }

    function storageStats() {
        const dbBytes = fileSizeSafe(dbPath);
        const walBytes = fileSizeSafe(`${dbPath}-wal`);
        const shmBytes = fileSizeSafe(`${dbPath}-shm`);
        const totalBytes = dbBytes + walBytes + shmBytes;
        return {
            dbBytes,
            walBytes,
            shmBytes,
            totalBytes,
            maxDbBytes,
            reserveBytes,
            availableBytes: Math.max(0, maxDbBytes - totalBytes),
        };
    }

    function assertDbCapacity(extraBytes = 0) {
        const stats = storageStats();
        if (stats.totalBytes + reserveBytes + extraBytes > maxDbBytes) {
            throw fail('db_quota_exhausted', `Probe database volume (${stats.totalBytes} + reserve ${reserveBytes}) exceeds cap (${maxDbBytes}).`, stats);
        }
        return stats;
    }

    function insertAudit(record) {
        const stmt = db.prepare(`
            INSERT INTO audit (at, op, initiator_id, authorizer_id, request_id, run_id, prior_state, next_state, reason, outcome, detail_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const detailJson = record.detail !== undefined
            ? serializeBounded(record.detail, summaryMaxBytes, 'audit.detail')
            : null;
        stmt.run(
            Number.isFinite(record.at) ? record.at : now(),
            record.op,
            record.initiatorId,
            record.authorizerId ?? null,
            record.requestId ?? null,
            record.runId ?? null,
            record.priorState ?? null,
            record.nextState ?? null,
            record.reason ?? null,
            record.outcome,
            detailJson,
        );
    }

    /**
     * Atomically commit a state mutation and its audit row in one SQLite IMMEDIATE transaction.
     * Any failure in either the mutation or audit insert rolls back both.
     */
    function commitWithAudit(fn, auditRecord) {
        assertOpen();
        db.exec('BEGIN IMMEDIATE;');
        try {
            const fnOut = fn(db);
            const finalAudit = typeof auditRecord === 'function'
                ? auditRecord(fnOut)
                : (fnOut && typeof fnOut === 'object' && fnOut.__audit ? fnOut.__audit : auditRecord);
            if (!finalAudit || typeof finalAudit !== 'object') {
                throw fail('invalid_audit_record', 'Every state mutation requires a valid audit record.');
            }
            insertAudit(finalAudit);
            db.exec('COMMIT;');
            return fnOut && typeof fnOut === 'object' && Object.hasOwn(fnOut, '__result') ? fnOut.__result : fnOut;
        } catch (error) {
            try {
                db.exec('ROLLBACK;');
            } catch {
                // Already rolled back or no active transaction.
            }
            throw error;
        }
    }

    function getRun(runId) {
        assertOpen();
        const row = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
        return mapRunRow(row);
    }

    function getRunByRequestId(requestId) {
        assertOpen();
        const row = db.prepare('SELECT * FROM runs WHERE request_id = ?').get(requestId);
        return mapRunRow(row);
    }

    function listRuns({ suiteId = null, limit = 50 } = {}) {
        assertOpen();
        const capped = Math.max(1, Math.min(Number(limit) || 50, 100));
        const rows = suiteId
            ? db.prepare('SELECT * FROM runs WHERE suite_id = ? ORDER BY created_at DESC LIMIT ?').all(suiteId, capped)
            : db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').all(capped);
        return rows.map(mapRunRow);
    }

    function activeSuite() {
        const row = db.prepare("SELECT * FROM suites WHERE state IN ('queued','running') LIMIT 1").get();
        if (!row) return null;
        return {
            suiteId: row.suite_id, actorId: row.actor_id, suiteMode: row.suite_mode,
            scenarioIds: JSON.parse(row.scenario_ids_json), runIds: JSON.parse(row.run_ids_json),
            currentIndex: row.current_index, state: row.state,
        };
    }

    function finishSuite(suite, state, reason, timestamp = now()) {
        commitWithAudit(() => {
            const updated = db.prepare(`
                UPDATE suites SET state = ?, updated_at = ?
                WHERE suite_id = ? AND state IN ('queued','running') AND current_index = ?
            `).run(state, timestamp, suite.suiteId, suite.currentIndex);
            if (!updated.changes) throw fail('suite_changed', 'Suite already advanced.');
        }, {
            at: timestamp, op: 'suite_finished', initiatorId: suite.actorId, priorState: suite.state,
            nextState: state, reason, outcome: state, detail: { suiteId: suite.suiteId },
        });
    }

    function listSuites({ suiteId = null, limit = 50 } = {}) {
        assertOpen();
        const capped = Math.max(1, Math.min(Number(limit) || 50, 100));
        const rows = suiteId
            ? db.prepare('SELECT * FROM suites WHERE suite_id = ? ORDER BY created_at DESC LIMIT ?').all(suiteId, capped)
            : db.prepare('SELECT * FROM suites ORDER BY created_at DESC LIMIT ?').all(capped);
        return rows.map((row) => ({
            suiteId: row.suite_id,
            requestId: row.request_id,
            suiteMode: row.suite_mode,
            scenarioIds: parseJson(row.scenario_ids_json) || [],
            runIds: parseJson(row.run_ids_json) || [],
            cases: parseJson(row.run_ids_json).map(getRun).filter(Boolean),
            sourceMode: 'live',
            currentIndex: row.current_index,
            status: row.state,
            state: row.state,
            actorId: row.actor_id,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        }));
    }

    function listAudit({ runId = null, limit = 100 } = {}) {
        assertOpen();
        const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
        const rows = runId
            ? db.prepare('SELECT * FROM audit WHERE run_id = ? ORDER BY id DESC LIMIT ?').all(runId, capped)
            : db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(capped);
        return rows.map((row) => ({
            id: row.id,
            at: row.at,
            op: row.op,
            initiatorId: row.initiator_id,
            authorizerId: row.authorizer_id,
            requestId: row.request_id,
            runId: row.run_id,
            priorState: row.prior_state,
            nextState: row.next_state,
            reason: row.reason,
            outcome: row.outcome,
            detail: parseJson(row.detail_json),
        }));
    }

    function listLeases({ nonterminalOnly = false } = {}) {
        assertOpen();
        const rows = nonterminalOnly
            ? db.prepare("SELECT * FROM leases WHERE state NOT IN ('cleaned') ORDER BY updated_at DESC").all()
            : db.prepare('SELECT * FROM leases ORDER BY updated_at DESC').all();
        return rows.map(mapLeaseRow);
    }

    function getPendingJournals() {
        assertOpen();
        const rows = db.prepare("SELECT * FROM journals WHERE state IN ('active-setup', 'temporary-verified', 'restore-pending', 'recovery-pending') ORDER BY created_at DESC").all();
        return rows.map(mapJournalRow);
    }

    function listEmergencyStops({ unreconciledOnly = false } = {}) {
        assertOpen();
        const rows = unreconciledOnly
            ? db.prepare('SELECT * FROM emergency_stops WHERE reconciled = 0 ORDER BY created_at DESC').all()
            : db.prepare('SELECT * FROM emergency_stops ORDER BY created_at DESC LIMIT 100').all();
        return rows.map((row) => ({
            stopId: row.stop_id,
            requestId: row.request_id,
            actorId: row.actor_id,
            reason: row.reason,
            generation: row.generation,
            source: row.source,
            reconciled: Boolean(row.reconciled),
            createdAt: row.created_at,
            reconciledAt: row.reconciled_at,
        }));
    }

    function allocateRun({
        runId,
        requestId,
        requestDigest,
        suiteId = null,
        scenarioId,
        presetId,
        mode = 'live',
        keyClass = 'fresh',
        lockKey = null,
        generation,
        challenge,
        artifactDigest,
        templateId = null,
        nonce = null,
        actorId,
        preSnapshot = null,
        isSeed = false,
        journalId = null,
        setupGeneration = null,
        timestamp = now(),
    }) {
        assertOpen();
        const existing = db.prepare('SELECT * FROM runs WHERE request_id = ?').get(requestId);
        if (existing) {
            if (existing.request_digest !== requestDigest) {
                throw fail('request_id_conflict', `requestId "${requestId}" was already used with a different payload.`);
            }
            return { deduplicated: true, run: mapRunRow(existing) };
        }

        const preSnapshotJson = serializeBounded(preSnapshot, summaryMaxBytes, 'preSnapshot');
        assertDbCapacity(Buffer.byteLength(preSnapshotJson || '', 'utf8') + 4096);

        return commitWithAudit(() => {
            // Re-check idempotency inside write transaction.
            const raceExisting = db.prepare('SELECT * FROM runs WHERE request_id = ?').get(requestId);
            if (raceExisting) {
                if (raceExisting.request_digest !== requestDigest) {
                    throw fail('request_id_conflict', `requestId "${requestId}" was already used with a different payload.`);
                }
                return {
                    __result: { deduplicated: true, run: mapRunRow(raceExisting) },
                    __audit: {
                        at: timestamp,
                        op: 'security_probe_run_start',
                        initiatorId: actorId,
                        requestId,
                        runId: raceExisting.run_id,
                        priorState: raceExisting.stage,
                        nextState: raceExisting.stage,
                        reason: 'idempotent_replay',
                        outcome: 'deduplicated',
                    },
                };
            }

            // Check unresolved cleanup / emergency stops.
            const unresolvedLease = db.prepare("SELECT run_id FROM leases WHERE state = 'unresolved' LIMIT 1").get();
            const unresolvedRun = db.prepare("SELECT run_id FROM runs WHERE cleanup_state = 'unresolved' LIMIT 1").get();
            const unreconciledStop = db.prepare('SELECT stop_id FROM emergency_stops WHERE reconciled = 0 LIMIT 1').get();
            if (unresolvedLease || unresolvedRun || unreconciledStop) {
                throw fail('cleanup_pending', 'Unresolved cleanup or emergency stop blocks new probe runs until reconciled.');
            }

            const suite = activeSuite();
            if ((suite?.suiteId ?? null) !== suiteId || (suite && suite.actorId !== actorId)) {
                throw fail('conflict_active_probe', 'The suite reservation changed or is owned by a different request.');
            }

            // Check pending setup journals.
            const pendingJournals = db.prepare("SELECT * FROM journals WHERE state IN ('active-setup', 'temporary-verified', 'restore-pending', 'recovery-pending')").all();
            if (pendingJournals.length > 0) {
                const blocking = pendingJournals.find((j) => j.state === 'recovery-pending' || j.state === 'restore-pending');
                if (blocking) {
                    throw fail('recovery_journal_pending', `Setup journal "${blocking.journal_id}" is in state "${blocking.state}"; no runs or seeds permitted.`);
                }
                const active = pendingJournals[0];
                if (!isSeed || !journalId || active.journal_id !== journalId || active.seed_used !== 0
                    || active.state !== 'temporary-verified' || active.actor_id !== actorId
                    || String(active.generation) !== setupGeneration) {
                    throw fail('recovery_journal_pending', `Setup journal "${active.journal_id}" requires a single bound seed after temporary settings are verified.`);
                }
                db.prepare('UPDATE journals SET seed_used = 1, seed_run_id = ?, updated_at = ? WHERE journal_id = ?')
                    .run(runId, timestamp, active.journal_id);
            } else if (isSeed) {
                throw fail('recovery_journal_pending', 'A seed run requires an active-setup journal.');
            }

            // Check single active workload lock and shared key/seed/cache lock.
            const activeLock = db.prepare('SELECT * FROM locks WHERE lock_key = ?').get(ACTIVE_WORKLOAD_LOCK);
            if (activeLock) {
                throw fail('conflict_active_probe', `Another probe workload (${activeLock.owner_run_id}) is currently active.`);
            }
            if (lockKey) {
                const keyLock = db.prepare('SELECT * FROM locks WHERE lock_key = ?').get(lockKey);
                if (keyLock) {
                    throw fail('conflict_active_probe', `Shared lock key "${lockKey}" is held by run "${keyLock.owner_run_id}".`);
                }
            }

            db.prepare(`
                INSERT INTO runs (
                    run_id, request_id, request_digest, suite_id, scenario_id, preset_id, mode, key_class, lock_key,
                    stage, verdict, cleanup_state, reconciled, is_seed, journal_id, generation, challenge,
                    artifact_digest, template_id, nonce, actor_id, pre_snapshot_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Requested', NULL, 'pending', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                runId,
                requestId,
                requestDigest,
                suiteId,
                scenarioId,
                presetId,
                mode,
                keyClass,
                lockKey,
                isSeed ? 1 : 0,
                journalId,
                generation,
                challenge,
                artifactDigest,
                templateId,
                nonce,
                actorId,
                preSnapshotJson,
                timestamp,
                timestamp,
            );

            db.prepare('INSERT INTO locks (lock_key, owner_run_id, lock_kind, acquired_at) VALUES (?, ?, ?, ?)')
                .run(ACTIVE_WORKLOAD_LOCK, runId, 'active_workload', timestamp);
            if (lockKey) {
                db.prepare('INSERT INTO locks (lock_key, owner_run_id, lock_kind, acquired_at) VALUES (?, ?, ?, ?)')
                    .run(lockKey, runId, 'shared_key', timestamp);
            }

            if (suite) {
                suite.runIds.push(runId);
                db.prepare(`
                    UPDATE suites SET state = 'running', run_ids_json = ?, current_index = ?, updated_at = ?
                    WHERE suite_id = ?
                `).run(JSON.stringify(suite.runIds), suite.runIds.length, timestamp, suiteId);
            }
            const created = mapRunRow(db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId));
            return {
                __result: { deduplicated: false, run: created },
                __audit: {
                    at: timestamp,
                    op: 'security_probe_run_start',
                    initiatorId: actorId,
                    requestId,
                    runId,
                    priorState: null,
                    nextState: 'Requested',
                    reason: isSeed ? 'seed_run_requested' : 'run_requested',
                    outcome: 'allocated',
                },
            };
        });
    }

    function reserveSuite({
        suiteId,
        requestId,
        requestDigest,
        suiteMode,
        scenarioIds,
        actorId,
        timestamp = now(),
    }) {
        assertOpen();
        const existing = db.prepare('SELECT * FROM suites WHERE request_id = ?').get(requestId);
        if (existing) {
            if (existing.request_digest !== requestDigest) {
                throw fail('request_id_conflict', `Suite requestId "${requestId}" was already used with a different payload.`);
            }
            return {
                deduplicated: true,
                suite: {
                    suiteId: existing.suite_id,
                    requestId: existing.request_id,
                    suiteMode: existing.suite_mode,
                    scenarioIds: parseJson(existing.scenario_ids_json) || [],
                    runIds: parseJson(existing.run_ids_json) || [],
                    state: existing.state,
                },
            };
        }
        assertDbCapacity(4096);
        return commitWithAudit(() => {
            const unresolvedLease = db.prepare("SELECT run_id FROM leases WHERE state = 'unresolved' LIMIT 1").get();
            const pendingJournal = db.prepare("SELECT journal_id FROM journals WHERE state IN ('active-setup', 'temporary-verified', 'restore-pending', 'recovery-pending') LIMIT 1").get();
            if (unresolvedLease) throw fail('cleanup_pending', 'Unresolved cleanup blocks suite reservation.');
            if (pendingJournal) throw fail('recovery_journal_pending', 'Pending setup journal blocks suite reservation.');
            if (activeSuite() || db.prepare('SELECT 1 FROM locks WHERE lock_key = ?').get(ACTIVE_WORKLOAD_LOCK)) {
                throw fail('conflict_active_probe', 'Another workload or suite is active.');
            }

            db.prepare(`
                INSERT INTO suites (suite_id, request_id, request_digest, suite_mode, scenario_ids_json, run_ids_json, current_index, state, actor_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, '[]', 0, 'queued', ?, ?, ?)
            `).run(suiteId, requestId, requestDigest, suiteMode, JSON.stringify(scenarioIds), actorId, timestamp, timestamp);
            return {
                __result: {
                    deduplicated: false,
                    suite: { suiteId, requestId, suiteMode, scenarioIds, runIds: [], state: 'queued' },
                },
                __audit: {
                    at: timestamp,
                    op: 'security_probe_suite_start',
                    initiatorId: actorId,
                    requestId,
                    priorState: null,
                    nextState: 'queued',
                    reason: `suite_${suiteMode}`,
                    outcome: 'reserved',
                    detail: { suiteId, count: scenarioIds.length },
                },
            };
        });
    }

    function consumeNonce(nonceKey, kind, runId = null, expiresAt = null, timestamp = now()) {
        const existing = db.prepare('SELECT nonce_key FROM nonces WHERE nonce_key = ?').get(nonceKey);
        if (existing) {
            throw fail('replay_detected', `Replay detected for ${kind} nonce "${nonceKey}".`);
        }
        db.prepare('INSERT INTO nonces (nonce_key, kind, run_id, used_at, expires_at) VALUES (?, ?, ?, ?, ?)')
            .run(nonceKey, kind, runId, timestamp, expiresAt);
    }

    function releaseLocksForRun(runId) {
        db.prepare('DELETE FROM locks WHERE owner_run_id = ?').run(runId);
    }

    function checkpointAndPrune({ timestamp = now() } = {}) {
        assertOpen();
        const prunedRunIds = [];
        commitWithAudit(() => {
            const rows = db.prepare(`
                SELECT run_id FROM runs
                WHERE reconciled = 1
                  AND stage IN ('Completed', 'Cancelled', 'Error', 'NotRun')
                  AND cleanup_state IN ('cleaned', 'none')
                  AND run_id NOT IN (SELECT run_id FROM leases WHERE state != 'cleaned')
                ORDER BY created_at DESC, rowid DESC
            `).all();
            if (rows.length > maxCompletedRuns) {
                const toDelete = rows.slice(maxCompletedRuns).map((r) => r.run_id);
                const delRun = db.prepare('DELETE FROM runs WHERE run_id = ?');
                const delLease = db.prepare("DELETE FROM leases WHERE run_id = ? AND state = 'cleaned'");
                for (const id of toDelete) {
                    delLease.run(id);
                    delRun.run(id);
                    prunedRunIds.push(id);
                }
            }
            db.prepare('DELETE FROM nonces WHERE expires_at IS NOT NULL AND expires_at < ?').run(timestamp);
            return {
                __result: { prunedCount: prunedRunIds.length, prunedRunIds },
                __audit: {
                    at: timestamp,
                    op: 'store_prune',
                    initiatorId: 'system:runner',
                    priorState: 'retention_check',
                    nextState: 'pruned',
                    reason: 'completed_history_retention',
                    outcome: 'ok',
                    detail: { prunedCount: prunedRunIds.length },
                },
            };
        });
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        return { prunedCount: prunedRunIds.length, prunedRunIds, storage: storageStats() };
    }

    function close() {
        if (closed) return;
        try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
            // Best effort during shutdown.
        }
        db.close();
        closed = true;
    }

    return {
        db,
        dbPath,
        summaryMaxBytes,
        maxCompletedRuns,
        storageStats,
        assertDbCapacity,
        commitWithAudit,
        allocateRun,
        reserveSuite,
        activeSuite,
        finishSuite,
        consumeNonce,
        releaseLocksForRun,
        getRun,
        getRunByRequestId,
        listRuns,
        listSuites,
        listAudit,
        listLeases,
        getPendingJournals,
        listEmergencyStops,
        checkpointAndPrune,
        serializeBounded: (val, label) => serializeBounded(val, summaryMaxBytes, label),
        isTerminalStage: (stage) => TERMINAL_STAGES.has(stage),
        close,
    };
}
