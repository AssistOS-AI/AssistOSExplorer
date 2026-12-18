import { fail } from './errors.mjs';
import { identityOf } from './admin.mjs';
import { assertVerifiedEnvelope } from './signing.mjs';

const VALID_ID_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;

export function createJournalHandlers({ store, now, currentKeyState, verifyFixtureBinding, verifyReplayAndExpiry, assertReady }) {
    async function handleJournalBegin(args, actor) {
        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.journal, signature: args.signature, keyState, label: 'journal_begin' });
        const j = args.journal;
        verifyFixtureBinding(j);
        const replay = verifyReplayAndExpiry(j, 'journal_begin', null);
        const journalId = String(j.journalId || '').trim();
        if (!VALID_ID_PATTERN.test(journalId)) throw fail('bad_request', 'Invalid journalId.');
        const journalGen = String(j.generation ?? j.enableGeneration ?? '').trim();
        if (!journalGen) throw fail('bad_request', 'Journal generation is required.');

        assertReady();
        const currentNow = now();
        const actorInfo = identityOf(actor);
        if (j.actorId !== actorInfo.id) throw fail('actor_mismatch', 'Journal actor mismatch.');
        const payloadJson = store.serializeBounded(j, 'journal');

        store.commitWithAudit(() => {
            store.consumeNonce(replay.nonceKey, 'journal', null, replay.expiresAt, currentNow);
            const active = store.db.prepare("SELECT journal_id FROM journals WHERE state IN ('active-setup', 'temporary-verified', 'restore-pending', 'recovery-pending') LIMIT 1").get();
            if (active) {
                throw fail('recovery_journal_pending', `Journal "${active.journal_id}" is already pending.`);
            }
            const activeRun = store.db.prepare("SELECT owner_run_id FROM locks WHERE lock_key = '__active_workload__'").get();
            if (activeRun) {
                throw fail('conflict_active_probe', `Active probe run "${activeRun.owner_run_id}" prevents opening a setup journal.`);
            }
            store.db.prepare(`
                INSERT INTO journals (journal_id, state, generation, workspace_id, box_id, actor_id, seed_used, payload_json, created_at, updated_at)
                VALUES (?, 'active-setup', ?, ?, ?, ?, 0, ?, ?, ?)
            `).run(journalId, journalGen, j.workspaceId ?? j.workspace ?? null, j.boxId ?? j.box ?? null, actorInfo.id, payloadJson, currentNow, currentNow);
        }, {
            at: currentNow,
            op: 'security_probe_journal_begin',
            initiatorId: actorInfo.id,
            priorState: null,
            nextState: 'active-setup',
            reason: 'journal_opened',
            outcome: 'ok',
            detail: { journalId, generation: journalGen },
        });

        return { acknowledged: true, journalId, state: 'active-setup', generation: journalGen };
    }

    async function handleJournalMark(args, actor) {
        const keyState = currentKeyState();
        assertVerifiedEnvelope({ payload: args.mark, signature: args.signature, keyState, label: 'journal_mark' });
        const m = args.mark;
        verifyFixtureBinding(m);
        const replay = verifyReplayAndExpiry(m, 'journal_mark', null);
        const journalId = String(m.journalId || '').trim();
        const priorState = String(m.priorState ?? m.expectedState ?? '').trim();
        const nextState = String(m.nextState || '').trim();
        const markGen = String(m.generation ?? m.enableGeneration ?? '').trim();
        const allowedNext = new Set(['temporary-verified', 'restore-pending', 'recovery-pending', 'restored-verified', 'retired', 'fixture-retired']);
        if (!allowedNext.has(nextState)) {
            throw fail('bad_request', `Invalid journal nextState "${nextState}".`);
        }

        const currentNow = now();
        const actorInfo = identityOf(actor);

        store.commitWithAudit(() => {
            store.consumeNonce(replay.nonceKey, 'journal', null, replay.expiresAt, currentNow);
            const row = store.db.prepare('SELECT * FROM journals WHERE journal_id = ?').get(journalId);
            if (!row) throw fail('journal_not_found', `Unknown journal "${journalId}".`);
            const original = JSON.parse(row.payload_json);
            if (row.actor_id !== actorInfo.id || m.actorId !== actorInfo.id || m.operationId !== original.operationId) throw fail('actor_mismatch', 'Journal owner or operation mismatch.');
            if (String(row.generation) !== markGen) throw fail('generation_mismatch', `Journal generation mismatch.`);
            const previousMark = original.lastMark;
            const equivalent = previousMark && ['journalId', 'operationId', 'actorId', 'generation', 'expectedState', 'nextState', 'previousValues', 'intendedValues', 'verifiedValues', 'policyRevision', 'outcome'].every((key) => JSON.stringify(previousMark[key] ?? null) === JSON.stringify(m[key] ?? null));
            if (row.state === nextState && equivalent) return;
            const stateMatches = row.state === priorState || (row.state === 'active-setup' && priorState === 'write-pending');
            if (!stateMatches) {
                throw fail('journal_state_mismatch', `Journal "${journalId}" is in state "${row.state}", expected "${priorState}".`);
            }
            if (String(row.generation) !== markGen) {
                throw fail('generation_mismatch', `Journal "${journalId}" generation mismatch.`);
            }
            const transitions = { 'active-setup': ['temporary-verified', 'recovery-pending'], 'temporary-verified': ['restore-pending', 'recovery-pending'], 'restore-pending': ['restored-verified', 'recovery-pending'], 'recovery-pending': ['restored-verified'] };
            if (!transitions[row.state]?.includes(nextState)) throw fail('journal_state_mismatch', 'Invalid journal transition.');
            if (nextState === 'restored-verified' && row.seed_run_id) {
                const seed = store.getRun(row.seed_run_id);
                const neverStarted = seed && ['NotRun', 'Cancelled'].includes(seed.stage)
                    && seed.admittedAt === null && seed.startedAt === null && seed.cleanupState === 'none';
                if (!seed || !seed.reconciled || !store.isTerminalStage(seed.stage)
                    || (!neverStarted && seed.cleanupState !== 'cleaned')) {
                    throw fail('cleanup_pending', 'Seed work must finish and clean up before restoration completes.');
                }
            }
            if (nextState === 'restored-verified' && (m.verifiedValues?.relearnMinutes !== original.originalValues?.relearnMinutes || !['restore-pending', 'recovery-pending'].includes(row.state))) throw fail('journal_restore_unverified', 'Restoration requires matching original readback.');
            const merged = { ...original, lastMark: m };
            const payloadJson = store.serializeBounded(merged, 'journal');
            store.db.prepare('UPDATE journals SET state = ?, payload_json = ?, updated_at = ? WHERE journal_id = ?')
                .run(nextState, payloadJson, currentNow, journalId);
        }, {
            at: currentNow,
            op: 'security_probe_journal_mark',
            initiatorId: actorInfo.id,
            priorState,
            nextState,
            reason: String(m.reason || 'journal_mark'),
            outcome: 'ok',
            detail: { journalId },
        });

        return { acknowledged: true, journalId, state: nextState };
    }

    return { handleJournalBegin, handleJournalMark };
}
