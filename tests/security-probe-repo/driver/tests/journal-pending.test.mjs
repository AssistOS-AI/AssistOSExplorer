import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SetupJournal } from '../lib/setupJournal.mjs';

test('lost runner acknowledgment retains the old state and durable transition', async () => {
    const journal = Object.create(SetupJournal.prototype);
    journal.journal = { state: 'restore-pending', original: { relearnMinutes: 60 }, intended: { relearnMinutes: 1 } };
    journal.clockFn = () => 1;
    journal._persistDriver = (value) => { journal.journal = structuredClone(value); return journal.journal; };
    journal._runnerMark = async () => { throw new Error('response lost'); };
    await assert.rejects(journal._markBoth({}, 'restored-verified', { verified: { relearnMinutes: 60 } }), /response lost/);
    assert.equal(journal.journal.state, 'restore-pending');
    assert.equal(journal.journal.pendingMark.mark.nextState, 'restored-verified');
    assert.equal(journal.journal.pendingMark.updated.verified.relearnMinutes, 60);
});

test('pending terminal acknowledgment requires retained lock and current readback', async (t) => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-pending-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const journalPath = path.join(dir, 'journal.json');
    const lockPath = path.join(dir, 'lock.json');
    const binding = { workspace: 'ws', box: 'box', containerId: 'container', bootId: 'boot', actorId: 'actor', enableGeneration: 7 };
    const updated = { ...binding, state: 'restored-verified', original: { relearnMinutes: 60 } };
    fs.writeFileSync(journalPath, JSON.stringify({ ...binding, state: 'restore-pending', original: { relearnMinutes: 60 }, pendingMark: { mark: { nextState: 'restored-verified' }, updated } }));
    const journal = new SetupJournal({ ...binding, journalPath, lockPath });
    let marks = 0;
    journal._runnerMark = async () => { marks++; };
    const monitorSession = { tool: async () => ({ settings: { relearnMinutes: 7 } }) };
    await assert.rejects(() => journal.recover({ monitorSession, continuousExclusion: true }), (err) => err.code === 'operator_lock_mismatch');
    fs.writeFileSync(lockPath, JSON.stringify({ ...binding, lockId: 'lock' }));
    await assert.rejects(() => journal.recover({ monitorSession, continuousExclusion: true }), (err) => err.code === 'restore_readback_mismatch');
    assert.equal(marks, 0);
    assert.equal(fs.existsSync(lockPath), true);
});
