import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../../securityProbeAgent/lib/errors.mjs';
import { createNonceHex } from '../../securityProbeAgent/lib/ids.mjs';
import { redactValue } from '../../securityProbeAgent/lib/redaction.mjs';
import { compareEffectivePolicy } from './evidenceCollector.mjs';
import { signJournalBegin, signJournalMark } from './signer.mjs';

export const TERMINAL_JOURNAL_STATES = Object.freeze(['restored-verified', 'fixture-retired', 'admission-denied']);

/**
 * Atomically write a JSON file using temp write + file fsync + rename + directory fsync.
 * Redacts any credential-like fields before writing.
 */
export function writeJournalAtomic(filePath, data, { fsApi = fs } = {}) {
    const dir = path.dirname(filePath);
    fsApi.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sanitized = redactValue(data);
    const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${createNonceHex(6)}.tmp`);
    const content = `${JSON.stringify(sanitized, null, 2)}\n`;
    const fd = fsApi.openSync(tmpPath, 'w', 0o600);
    try {
        fsApi.writeFileSync(fd, content, 'utf8');
        fsApi.fsyncSync(fd);
    } finally {
        fsApi.closeSync(fd);
    }
    fsApi.renameSync(tmpPath, filePath);
    const dirFd = fsApi.openSync(dir, 'r');
    try {
        fsApi.fsyncSync(dirFd);
    } finally {
        fsApi.closeSync(dirFd);
    }
    return sanitized;
}

export function readJournalFile(filePath, { fsApi = fs } = {}) {
    if (!fsApi.existsSync(filePath)) return null;
    const raw = fsApi.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
}

/**
 * Verify exclusive fixture boundary and run an active second-writer refusal probe.
 * Refuses live settings changes immediately if a second client can write.
 */
export async function probeSecondWriterBlocked({
    exclusiveBoundary = false,
    activeUserSessions = 0,
    concurrentAutomation = false,
    secondWriterAttempt,
} = {}) {
    if (exclusiveBoundary !== true) {
        return {
            ok: false,
            code: 'exclusive_boundary_unverified',
            reason: 'Exclusive fixture boundary is not guaranteed; live settings changes refused.',
        };
    }
    if (Number(activeUserSessions) > 0 || concurrentAutomation === true) {
        return {
            ok: false,
            code: 'concurrent_writers_present',
            reason: 'Active user sessions or concurrent automation detected; live settings changes refused.',
        };
    }
    if (typeof secondWriterAttempt !== 'function') {
        return {
            ok: false,
            code: 'second_writer_probe_missing',
            reason: 'Active second-writer refusal probe callback is required.',
        };
    }
    let attemptResult;
    try {
        attemptResult = await secondWriterAttempt();
    } catch (error) {
        return {
            ok: true,
            code: null,
            reason: `Second writer blocked with refusal: ${error?.code || error?.message || 'refused'}`,
        };
    }
    if (attemptResult?.blocked === true || attemptResult?.ok === false) {
        return {
            ok: true,
            code: null,
            reason: `Second writer blocked (${attemptResult.code || attemptResult.reason || 'refused'}).`,
        };
    }
    return {
        ok: false,
        code: 'second_writer_not_blocked',
        reason: 'Second-writer probe succeeded in writing settings; live settings changes refused immediately.',
    };
}

/**
 * Acquire an exclusive file lock bound to workspace and Box enableGeneration.
 */
export function acquireOperatorLock(lockPath, { workspace, box, enableGeneration, actorId, fsApi = fs } = {}) {
    fsApi.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    const lockRecord = redactValue({
        lockId: createNonceHex(8),
        pid: process.pid,
        workspace,
        box,
        enableGeneration,
        actorId,
        acquiredAt: Date.now(),
    });
    let fd;
    try {
        fd = fsApi.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
        if (error?.code === 'EEXIST') {
            throw fail('operator_lock_held', `Exclusive operator lock already exists at ${lockPath}.`);
        }
        throw error;
    }
    try {
        fsApi.writeFileSync(fd, `${JSON.stringify(lockRecord, null, 2)}\n`, 'utf8');
        fsApi.fsyncSync(fd);
    } finally {
        fsApi.closeSync(fd);
    }
    return lockRecord;
}

export function releaseOperatorLock(lockPath, { lockId = null, fsApi = fs } = {}) {
    if (!fsApi.existsSync(lockPath)) return false;
    if (lockId) {
        try {
            const current = JSON.parse(fsApi.readFileSync(lockPath, 'utf8'));
            if (current.lockId && current.lockId !== lockId) {
                throw fail('operator_lock_mismatch', 'Cannot release operator lock owned by another operation.');
            }
        } catch (error) {
            if (error?.code === 'operator_lock_mismatch') throw error;
        }
    }
    fsApi.unlinkSync(lockPath);
    return true;
}

async function sleepMs(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exclusive single-writer setup & restoration journal engine.
 */
export class SetupJournal {
    constructor({
        journalPath,
        lockPath,
        workspace,
        box,
        containerId = null,
        bootId = null,
        baseUrl = 'http://127.0.0.1:19000',
        enableGeneration,
        actorId,
        privateKeyPem,
        keyId = null,
        fsApi = fs,
        clockFn = Date.now,
    } = {}) {
        if (!journalPath || !lockPath) throw fail('invalid_journal_config', 'journalPath and lockPath are required.');
        if (typeof containerId !== 'string' || containerId.trim() === '') {
            throw fail('missing_binding_field', 'SetupJournal requires containerId binding.');
        }
        if (typeof bootId !== 'string' || bootId.trim() === '') {
            throw fail('missing_binding_field', 'SetupJournal requires bootId binding.');
        }
        this.journalPath = journalPath;
        this.lockPath = lockPath;
        this.workspace = workspace;
        this.box = box;
        this.containerId = containerId.trim();
        this.bootId = bootId.trim();
        this.baseUrl = baseUrl;
        this.enableGeneration = enableGeneration;
        this.actorId = actorId;
        this.privateKeyPem = privateKeyPem;
        this.keyId = keyId;
        this.fsApi = fsApi;
        this.clockFn = clockFn;
        this.lockRecord = null;
        this.journal = readJournalFile(journalPath, { fsApi });
    }

    _persistDriver(nextJournal) {
        this.journal = writeJournalAtomic(this.journalPath, nextJournal, { fsApi: this.fsApi });
        return this.journal;
    }

    async _runnerBegin(probeSession, journal) {
        if (!probeSession || typeof probeSession.tool !== 'function') {
            throw fail('journal_ack_failed', 'Probe session is required for runner journal acknowledgment.');
        }
        const signed = signJournalBegin(
            {
                journalId: journal.journalId,
                operationId: journal.operationId,
                actorId: this.actorId,
                workspace: this.workspace,
                box: this.box,
                ...(this.containerId ? { containerId: this.containerId } : {}),
                ...(this.bootId ? { bootId: this.bootId } : {}),
                enableGeneration: this.enableGeneration,
                expectedState: 'none',
                originalValues: journal.original,
                intendedValues: journal.intended,
                baselineKeys: journal.baselineKeys,
                policyRevision: journal.policyRevision,
                expectedEffects: journal.expectedEffects,
                recoveryOwner: this.actorId,
                issuedAt: this.clockFn(),
            },
            this.privateKeyPem,
            { keyId: this.keyId },
        );
        const resp = await probeSession.tool('security_probe_journal_begin', {
            journal: signed.journal,
            signature: signed.signature,
        });
        if (!resp || resp.ok === false || resp.acknowledged !== true) {
            throw fail('journal_ack_failed', 'Runner failed to acknowledge security_probe_journal_begin.');
        }
        return resp;
    }

    async _runnerMark(probeSession, { expectedState, nextState, previousValues = null, intendedValues = null, verifiedValues = null, policyRevision = null, outcome = null }) {
        if (!probeSession || typeof probeSession.tool !== 'function') {
            throw fail('journal_ack_failed', 'Probe session is required for runner journal acknowledgment.');
        }
        const signed = signJournalMark(
            {
                journalId: this.journal.journalId,
                operationId: this.journal.operationId,
                actorId: this.actorId,
                workspace: this.workspace,
                box: this.box,
                ...(this.containerId ? { containerId: this.containerId } : {}),
                ...(this.bootId ? { bootId: this.bootId } : {}),
                enableGeneration: this.enableGeneration,
                expectedState,
                nextState,
                previousValues,
                intendedValues,
                verifiedValues,
                policyRevision,
                outcome,
                issuedAt: this.clockFn(),
            },
            this.privateKeyPem,
            { keyId: this.keyId },
        );
        const resp = await probeSession.tool('security_probe_journal_mark', {
            mark: signed.mark,
            signature: signed.signature,
        });
        if (!resp || resp.ok === false || resp.acknowledged !== true) {
            throw fail('journal_ack_failed', `Runner failed to acknowledge security_probe_journal_mark (${nextState}).`);
        }
        return resp;
    }

    async _markBoth(probeSession, nextState, fields = {}) {
        const expectedState = this.journal?.state || 'none';
        const updated = { ...this.journal, ...fields, state: nextState, updatedAt: this.clockFn() };
        const mark = {
            expectedState, nextState,
            previousValues: fields.previous ?? updated.previous,
            intendedValues: fields.intended ?? updated.intended,
            verifiedValues: fields.verified ?? null,
            policyRevision: fields.policyRevision ?? updated.policyRevision,
            outcome: fields.outcome ?? null,
        };
        this._persistDriver({ ...this.journal, pendingMark: { mark, updated } });
        await this._runnerMark(probeSession, mark);
        return this._persistDriver({ ...updated, runnerAcknowledgedState: nextState });
    }

    /**
     * Prepare a fresh disposable fixture, shorten relearnMinutes to 1, verify firstSeenAt !== null,
     * trigger learn_again, execute the single-use bound seed, verify seed key/fingerprints, wait for normal, and restore.
     */
    async prepareAndSeed({
        monitorSession,
        probeSession,
        agent,
        exclusivity,
        seedFn,
        expectedSeed = null,
        pollIntervalMs = 200,
        waitNormalTimeoutMs = 120_000,
        policyMonitor = null,
        checkContinuity = null,
    } = {}) {
        if (this.journal && (!TERMINAL_JOURNAL_STATES.includes(this.journal.state)
            || this.journal.pendingMark || this.journal.runnerAcknowledgedState !== this.journal.state)) {
            throw fail('recovery_journal_pending', `Unresolved setup journal (${this.journal.state}) blocks new setup work.`);
        }

        const probeResult = await probeSecondWriterBlocked(exclusivity);
        if (!probeResult.ok) {
            throw fail(probeResult.code, probeResult.reason);
        }

        this.lockRecord = acquireOperatorLock(this.lockPath, {
            workspace: this.workspace,
            box: this.box,
            enableGeneration: this.enableGeneration,
            actorId: this.actorId,
            fsApi: this.fsApi,
        });

        let newJournalPersisted = false;
        try {
            const agentsBefore = (await monitorSession.tool('security_monitor_agents_list', {})).agents || [];
            const agentRow = agentsBefore.find((row) => row.agent === agent);
            if (!agentRow) {
                throw fail('agent_not_found', `Agent ${agent} is missing from Monitor agents list.`);
            }
            if (agentRow.firstSeenAt === null || agentRow.firstSeenAt === undefined) {
                throw fail(
                    'agent_not_yet_seen',
                    `Agent ${agent} has firstSeenAt === null; wait for first sighting before calling learn_again.`,
                );
            }

            const settingsBefore = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
            const originalRelearn = settingsBefore?.relearnMinutes;
            if (!Number.isInteger(originalRelearn)) {
                throw fail('invalid_settings', 'Monitor settings.relearnMinutes must be an integer.');
            }
            const statusBefore = (await monitorSession.tool('security_monitor_status_get', {})).status;
            const baselinePrograms = (await monitorSession.tool('security_monitor_programs_list', { agent, limit: 1000, offset: 0 })).programs || [];

            const journalId = `sj_${createNonceHex(8)}`;
            const operationId = `op_${createNonceHex(8)}`;
            const setupGeneration = String(this.enableGeneration);
            const initialJournal = {
                journalId,
                operationId,
                setupGeneration,
                actorId: this.actorId,
                workspace: this.workspace,
                box: this.box,
                containerId: this.containerId,
                bootId: this.bootId,
                enableGeneration: this.enableGeneration,
                agent,
                state: 'write-pending',
                original: { relearnMinutes: originalRelearn },
                previous: { relearnMinutes: originalRelearn },
                intended: { relearnMinutes: 1 },
                policyEdits: Boolean(policyMonitor),
                policyRevision: statusBefore?.policy?.revision ?? null,
                baselineKeys: baselinePrograms.map((p) => p.key),
                expectedEffects: ['relearnMinutes=1', `learn_again:${agent}`, `seed:${agent}`],
                seedConsumed: false,
                createdAt: this.clockFn(),
                updatedAt: this.clockFn(),
            };

            // Persist durable driver journal AND obtain runner acknowledgment before any Monitor write.
            this._persistDriver(initialJournal);
            newJournalPersisted = true;
            try {
                await this._runnerBegin(probeSession, initialJournal);
            } catch (error) {
                this._persistDriver({ ...initialJournal, beginUncertain: true, error: error.message });
                throw error;
            }

            // Write temporary relearnMinutes: 1 (if original wasn't already 1).
            if (originalRelearn !== 1) {
                this._persistDriver({ ...this.journal, writeUncertain: true });
                await monitorSession.tool('security_monitor_settings_update', { relearnMinutes: 1 });
                const verifiedSettings = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
                if (verifiedSettings?.relearnMinutes !== 1) {
                    throw fail('relearn_write_unverified', 'Failed to verify temporary relearnMinutes=1 after update.');
                }
                this._persistDriver({ ...this.journal, writeUncertain: false });
            }
            await this._markBoth(probeSession, 'temporary-verified', {
                verified: { relearnMinutes: 1 },
            });

            // Open learning window and verify learning.state === 'learning'.
            await monitorSession.tool('security_monitor_agent_learn_again', { agent });
            const agentsAfterLearn = (await monitorSession.tool('security_monitor_agents_list', {})).agents || [];
            const learningRow = agentsAfterLearn.find((row) => row.agent === agent);
            if (learningRow?.learning?.state !== 'learning') {
                throw fail('learning_window_not_open', `Expected ${agent} learning.state === 'learning' after learn_again.`);
            }

            // Execute ONLY the single-use bound seed when in temporary-verified state.
            if (this.journal.state !== 'temporary-verified' || this.journal.seedConsumed) {
                throw fail('seed_not_permitted', 'Seed work is permitted only once in temporary-verified state.');
            }
            if (typeof seedFn !== 'function') {
                throw fail('missing_seed_fn', 'Bound one-use seed callback is required.');
            }
            this._persistDriver({ ...this.journal, seedConsumed: true, seedStartedAt: this.clockFn() });
            const seedResult = await seedFn({
                journalId,
                operationId,
                setupGeneration,
                actorId: this.actorId,
                agent,
                tempRelearnMinutes: 1,
            });

            // Verify exact seed key and fingerprints in programs_list.
            const afterSeedPrograms = (await monitorSession.tool('security_monitor_programs_list', { agent, limit: 1000, offset: 0 })).programs || [];
            let matchedSeed = null;
            if (expectedSeed) {
                matchedSeed = afterSeedPrograms.find((entry) => (
                    entry.key === expectedSeed.key
                    && (!expectedSeed.exeSha256 || entry.exeSha256 === expectedSeed.exeSha256)
                    && (!expectedSeed.scriptSha256 || entry.scriptSha256 === expectedSeed.scriptSha256)
                )) || null;
                if (!matchedSeed) {
                    throw fail('seed_verification_failed', `Seed program key ${expectedSeed.key} with expected fingerprints was not found.`);
                }
            }

            // Wait for learning.state === 'normal'.
            const deadline = this.clockFn() + waitNormalTimeoutMs;
            let settledRow = null;
            while (this.clockFn() <= deadline) {
                const rows = (await monitorSession.tool('security_monitor_agents_list', {})).agents || [];
                const row = rows.find((r) => r.agent === agent);
                if (row?.learning?.state === 'normal') {
                    settledRow = row;
                    break;
                }
                await sleepMs(pollIntervalMs);
            }
            if (!settledRow) {
                throw fail('learning_settle_timeout', `Agent ${agent} did not reach learning.state === 'normal' before deadline.`);
            }

            const restoreResult = await this.restore({
                monitorSession,
                probeSession,
                policyMonitor,
                checkContinuity,
            });

            return {
                ok: true,
                journal: this.journal,
                seedResult,
                matchedSeed,
                restoreResult,
            };
        } catch (error) {
            if (!newJournalPersisted) {
                releaseOperatorLock(this.lockPath, { lockId: this.lockRecord?.lockId, fsApi: this.fsApi });
                this.lockRecord = null;
            } else if (!this.journal.pendingMark && !this.journal.beginUncertain && !TERMINAL_JOURNAL_STATES.includes(this.journal.state) && this.journal.state !== 'recovery-pending') {
                const priorState = this.journal.state === 'write-pending' ? 'active-setup' : this.journal.state;
                this._persistDriver({
                    ...this.journal,
                    state: 'recovery-pending',
                    error: String(error?.message || error),
                    updatedAt: this.clockFn(),
                });
                try {
                    await this._runnerMark(probeSession, {
                        expectedState: priorState,
                        nextState: 'recovery-pending',
                        outcome: { code: error?.code || 'setup_error', reason: String(error?.message || error) },
                    });
                } catch {
                    // Preserve local recovery-pending record if runner is unavailable.
                }
            }
            throw error;
        }
    }

    /**
     * Restore original settings safely. Persists `restore-pending` first, revalidates continuous exclusion
     * and generation, reads current value before writing, and freezes without overwriting any competing edit.
     */
    async restore({
        monitorSession,
        probeSession,
        policyMonitor = null,
        checkContinuity = null,
        inFlightUncertain = false,
        currentEnableGeneration = this.enableGeneration,
    } = {}) {
        if (!this.journal) throw fail('missing_journal', 'No setup journal to restore.');
        if (this.journal.state === 'restored-verified') {
            if (this.journal.pendingMark || this.journal.runnerAcknowledgedState !== 'restored-verified' || this.fsApi.existsSync(this.lockPath)) throw fail('recovery_pending', 'Use recovery to reconcile the journal and retained lock.');
            return { ok: true, state: 'restored-verified', alreadyRestored: true };
        }

        const restoreStartedAt = this.clockFn();
        // Persist restore-pending BEFORE any readback or restore write.
        await this._markBoth(probeSession, 'restore-pending', { restoreStartedAt });

        const freeze = async (code, reason, extra = {}) => {
            this._persistDriver({
                ...this.journal,
                state: 'recovery-pending',
                freezeReason: reason,
                frozenValue: extra.currentValue ?? null,
                updatedAt: this.clockFn(),
            });
            try {
                await this._runnerMark(probeSession, {
                    expectedState: 'restore-pending',
                    nextState: 'recovery-pending',
                    outcome: { code, reason, ...extra },
                });
            } catch {
                // Keep local durable recovery-pending even if runner is unreachable.
            }
            throw fail(code, reason, extra);
        };

        if (inFlightUncertain === true || this.journal.writeUncertain === true) {
            await freeze('in_flight_uncertainty', 'An earlier settings operation may still be in flight; freezing without overwriting.');
        }

        if (String(currentEnableGeneration) !== String(this.journal.enableGeneration)) {
            await freeze(
                'generation_changed',
                `Enable generation changed from ${this.journal.enableGeneration} to ${currentEnableGeneration}; freezing restoration.`,
            );
        }

        if (typeof checkContinuity !== 'function') await freeze('exclusion_lost', 'Continuous writer exclusion was not verified.');
        if (typeof checkContinuity === 'function') {
            const cont = await checkContinuity();
            if (!cont || cont.ok === false) {
                await freeze('exclusion_lost', cont?.reason || 'Continuous writer exclusion lapsed; freezing restoration.');
            }
        }

        const currentSettings = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
        const currentVal = currentSettings?.relearnMinutes;
        const origVal = this.journal.original.relearnMinutes;
        const intendedVal = this.journal.intended.relearnMinutes;

        if (currentVal !== origVal && currentVal !== intendedVal) {
            // Competing write detected (e.g., 60 -> 1 -> 7). Never overwrite 7!
            await freeze(
                'competing_write_detected',
                `Detected competing relearnMinutes=${currentVal} (expected ${intendedVal} or ${origVal}); freezing without overwriting ${currentVal}.`,
                { currentValue: currentVal, originalValue: origVal, intendedValue: intendedVal },
            );
        }

        if (currentVal !== origVal) {
            this._persistDriver({ ...this.journal, writeUncertain: true });
            await monitorSession.tool('security_monitor_settings_update', { relearnMinutes: origVal });
            const readback = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
            if (readback?.relearnMinutes !== origVal) {
                await freeze('restore_readback_mismatch', `Expected relearnMinutes=${origVal} after restore, got ${readback?.relearnMinutes}.`, {
                    currentValue: readback?.relearnMinutes,
                });
            }
        }

        this._persistDriver({ ...this.journal, writeUncertain: false });
        if (this.journal.policyEdits || policyMonitor) {
            if (!policyMonitor) {
                await freeze('policy_ack_missing', 'Policy restoration verification requires fresh Router hello, Monitor ack, and Router audit.');
            }
            const policyInputs = typeof policyMonitor === 'function' ? await policyMonitor() : policyMonitor;
            const policyCheck = compareEffectivePolicy({
                ...policyInputs,
                minAckedAt: policyInputs?.minAckedAt ?? restoreStartedAt,
            });
            if (!policyCheck.ok) {
                await freeze(
                    policyCheck.code || 'stale_policy_ack',
                    `Policy acknowledgment or echo verification failed (${policyCheck.mismatches.map((m) => m.reason || m.field).join('; ')}).`,
                    { mismatches: policyCheck.mismatches },
                );
            }
        }

        await this._markBoth(probeSession, 'restored-verified', {
            verified: { relearnMinutes: origVal },
            outcome: { restored: true, restoredAt: this.clockFn() },
        });
        releaseOperatorLock(this.lockPath, { lockId: this.lockRecord?.lockId, fsApi: this.fsApi });
        this.lockRecord = null;
        return { ok: true, state: 'restored-verified', restoredValue: origVal };
    }

    /**
     * Recover from lost write/restore response, browser close, runner restart, or driver restart.
     * Quarantines and retires ONLY the authorized disposable fixture when exclusion or ownership is uncertain.
     */
    async recover({
        monitorSession,
        probeSession = null,
        policyMonitor = null,
        continuousExclusion = false,
        uncertainOwnership = false,
        currentEnableGeneration = this.enableGeneration,
        retireFixtureFn = null,
    } = {}) {
        this.journal = readJournalFile(this.journalPath, { fsApi: this.fsApi });
        if (!this.journal) {
            return { ok: true, state: 'none', action: 'no_pending_journal' };
        }
        for (const [key, value] of Object.entries({ workspace: this.workspace, box: this.box, containerId: this.containerId, bootId: this.bootId, actorId: this.actorId, enableGeneration: this.enableGeneration })) {
            if (String(this.journal[key]) !== String(value)) throw fail('journal_binding_mismatch', `Journal ${key} does not match recovery target.`);
        }
        if (TERMINAL_JOURNAL_STATES.includes(this.journal.state) && !this.journal.pendingMark) {
            if (this.journal.runnerAcknowledgedState !== this.journal.state) throw fail('journal_ack_failed', 'Terminal state lacks durable runner acknowledgment.');
            if (this.fsApi.existsSync(this.lockPath)) {
                const lock = readJournalFile(this.lockPath, { fsApi: this.fsApi });
                if (!lock || lock.workspace !== this.workspace || lock.box !== this.box || lock.actorId !== this.actorId || String(lock.enableGeneration) !== String(this.enableGeneration)) throw fail('operator_lock_mismatch', 'Terminal journal lock does not match.');
                releaseOperatorLock(this.lockPath, { lockId: lock.lockId, fsApi: this.fsApi });
            }
            return { ok: true, state: this.journal.state, action: 'already_terminal' };
        }
        if (!continuousExclusion || uncertainOwnership || this.journal.writeUncertain || this.journal.beginUncertain || String(currentEnableGeneration) !== String(this.journal.enableGeneration)) {
            throw fail('recovery_pending', 'Exclusion, ownership or outstanding operation outcome is uncertain; preserve the fixture and journal.');
        }
        const lock = readJournalFile(this.lockPath, { fsApi: this.fsApi });
        if (!lock || lock.workspace !== this.workspace || lock.box !== this.box || lock.actorId !== this.actorId || String(lock.enableGeneration) !== String(this.enableGeneration)) throw fail('operator_lock_mismatch', 'Recovery requires the matching retained operator lock.');
        this.lockRecord = lock;
        if (this.journal.pendingMark) {
            const pending = this.journal.pendingMark;
            if (pending.mark.nextState === 'restored-verified') {
                const readback = await monitorSession?.tool('security_monitor_settings_get', {});
                if (readback?.settings?.relearnMinutes !== this.journal.original.relearnMinutes) throw fail('restore_readback_mismatch', 'Pending restoration no longer matches the original value.');
                if (this.journal.policyEdits) {
                    const policyInputs = typeof policyMonitor === 'function' ? await policyMonitor() : policyMonitor;
                    if (!policyInputs || !compareEffectivePolicy({ ...policyInputs, minAckedAt: policyInputs.minAckedAt ?? this.journal.createdAt }).ok) throw fail('policy_ack_missing', 'Pending restoration requires a fresh policy acknowledgment.');
                }
            }
            await this._runnerMark(probeSession, pending.mark);
            this._persistDriver({ ...pending.updated, runnerAcknowledgedState: pending.mark.nextState });
            if (TERMINAL_JOURNAL_STATES.includes(this.journal.state)) {
                releaseOperatorLock(this.lockPath, { lockId: lock.lockId, fsApi: this.fsApi });
                return { ok: true, state: this.journal.state, journal: this.journal };
            }
        }
        const retireFixture = async (reason) => { throw fail('recovery_pending', `Recovery requires verified fixture retirement: ${reason}`); };

        if (this.journal.state === 'temporary-verified') {
            await this._markBoth(probeSession, 'restore-pending');
        } else if (this.journal.state === 'write-pending' || this.journal.state === 'active-setup') {
            await this._markBoth(probeSession, 'recovery-pending');
        }

        const currentSettings = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
        const currentVal = currentSettings?.relearnMinutes;
        const origVal = this.journal.original.relearnMinutes;
        const intendedVal = this.journal.intended.relearnMinutes;

        if (currentVal !== origVal && currentVal !== intendedVal) {
            // Competing edit present (e.g. 7). Do NOT overwrite 7!
            this._persistDriver({
                ...this.journal,
                state: 'recovery-pending',
                frozenValue: currentVal,
                freezeReason: `competing_write_detected:${currentVal}`,
                updatedAt: this.clockFn(),
            });
            if (typeof retireFixtureFn === 'function') {
                return retireFixture('competing_write_preserved', { currentValue: currentVal });
            }
            throw fail(
                'competing_write_detected',
                `Recovery frozen: relearnMinutes is ${currentVal}, preserving competing edit without overwriting.`,
                { currentValue: currentVal },
            );
        }

        if (currentVal !== origVal) {
            this._persistDriver({ ...this.journal, writeUncertain: true });
            await monitorSession.tool('security_monitor_settings_update', { relearnMinutes: origVal });
            const readback = (await monitorSession.tool('security_monitor_settings_get', {})).settings;
            if (readback?.relearnMinutes !== origVal) {
                return retireFixture('restore_readback_failed', { currentValue: readback?.relearnMinutes });
            }
        }

        this._persistDriver({ ...this.journal, writeUncertain: false });
        if (this.journal.policyEdits || policyMonitor) {
            const policyInputs = typeof policyMonitor === 'function' ? await policyMonitor() : policyMonitor;
            const policyCheck = compareEffectivePolicy({
                ...(policyInputs || {}),
                minAckedAt: policyInputs?.minAckedAt ?? this.journal.createdAt,
            });
            if (!policyCheck.ok) {
                return retireFixture('stale_or_invalid_policy_ack', { mismatches: policyCheck.mismatches });
            }
        }

        if (!probeSession || typeof probeSession.tool !== 'function') {
            throw fail('journal_ack_failed', 'Runner probeSession is required to reconcile runner journal before clearing lock.');
        }
        const finalJournal = await this._markBoth(probeSession, 'restored-verified', {
            verified: { relearnMinutes: origVal },
            outcome: { restored: true },
        });
        releaseOperatorLock(this.lockPath, { fsApi: this.fsApi });
        this.lockRecord = null;
        return { ok: true, state: 'restored-verified', journal: finalJournal };
    }
}
