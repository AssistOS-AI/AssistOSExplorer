import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { LIMITS, MS_DAY, MS_HOUR, DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { CORE_MIGRATIONS, openStore } from '../lib/store.mjs';
import { createClock, tempDir } from './helpers.mjs';

async function open(t, options = {}) {
    const directory = await tempDir(t);
    const clock = createClock();
    const store = openStore({ path: path.join(directory, 'm.sqlite'), now: clock.now, ...options });
    t.after(() => { try { store.close(); } catch { /* closed by the test */ } });
    return { store, clock, directory, file: path.join(directory, 'm.sqlite') };
}

test('the database is in WAL mode with incremental auto-vacuum, set before the first table', async (t) => {
    const { store } = await open(t);
    assert.equal(store.pragma('auto_vacuum'), 2);
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

test('a file that was created without incremental auto-vacuum is converted when it is opened', async (t) => {
    const directory = await tempDir(t);
    const file = path.join(directory, 'old.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE t (a)');
    assert.equal(old.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 0);
    old.close();
    const store = openStore({ path: file });
    t.after(() => store.close());
    assert.equal(store.pragma('auto_vacuum'), 2);
});

test('migrations are an ordered array applied once, by name; later phases append theirs', async (t) => {
    const directory = await tempDir(t);
    const file = path.join(directory, 'm.sqlite');
    const extra = [{ name: 'later-001', sql: 'CREATE TABLE later (a INTEGER)' }];
    let store = openStore({ path: file, migrations: extra });
    assert.deepEqual(store.db.prepare('SELECT name FROM schema_migrations ORDER BY applied_at, name').all().map((row) => row.name).sort(), [...CORE_MIGRATIONS.map((m) => m.name), 'later-001'].sort());
    store.close();
    store = openStore({ path: file, migrations: extra });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, CORE_MIGRATIONS.length + 1, 'nothing is applied twice');
    store.close();
});

test('a finding that repeats updates its counter, keeps the first sighting and only raises the severity', async (t) => {
    const { store } = await open(t);
    const first = store.upsertFinding({ agent: 'a/b', rule: 'R2', key: 'k1', severity: 'medium', title: 'T', program: { pid: 1 }, at: 100 });
    const again = store.upsertFinding({ agent: 'a/b', rule: 'R2', key: 'k1', severity: 'high', title: 'T', program: { pid: 2 }, at: 200 });
    const lower = store.upsertFinding({ agent: 'a/b', rule: 'R2', key: 'k1', severity: 'low', title: 'T', at: 300 });
    assert.deepEqual([first.created, again.created, lower.created], [true, false, false]);
    const finding = store.getFinding(first.id);
    assert.equal(finding.count, 3);
    assert.equal(finding.firstAt, 100);
    assert.equal(finding.lastAt, 300);
    assert.equal(finding.severity, 'high');
    assert.deepEqual(finding.program, { pid: 1 });
    assert.equal(store.countFindings(), 1);
    store.upsertFinding({ agent: 'a/b', rule: 'R2', key: 'k2', severity: 'low', title: 'T', at: 400 });
    store.upsertFinding({ agent: 'a/c', rule: 'R2', key: 'k1', severity: 'low', title: 'T', at: 400 });
    assert.equal(store.countFindings(), 3);
    assert.throws(() => store.getFinding('12x'), (error) => error.code === 'invalid_finding');
});

test('finding pages continue in severity, time and ID order', async (t) => {
    const { store } = await open(t);
    const add = (key, severity, at) => store.upsertFinding({ agent: 'a/b', rule: 'R1', key, severity, title: 'T', at }).id;
    const high = add('high', 'high', 10);
    const medium1 = add('medium1', 'medium', 20);
    const medium2 = add('medium2', 'medium', 20);
    const low = add('low', 'low', 30);
    const found = [];
    let before;
    for (;;) {
        const page = store.listFindings({ limit: 1, before });
        if (!page.length) break;
        found.push(page[0].id);
        before = page[0].id;
    }
    assert.deepEqual(found, [high, medium2, medium1, low]);
});

test('notes, status and the stop record of a finding are stored; notes are bounded', async (t) => {
    const { store } = await open(t);
    const { id } = store.upsertFinding({ agent: 'a/b', rule: 'R1', key: 'k', severity: 'high', title: 'T', at: 1 });
    store.addFindingNote(id, { at: 5, by: 'ana', text: 'x'.repeat(5000) });
    store.setFindingStatus(id, 'acknowledged');
    store.setFindingStop(id, { requestedAt: 6, requestedBy: 'ana', outcome: 'disabled', outcomeAt: 7 });
    const finding = store.getFinding(id);
    assert.equal(finding.status, 'acknowledged');
    assert.equal(finding.notes[0].text.length, 2000);
    assert.deepEqual(finding.stop, { requestedAt: 6, requestedBy: 'ana', outcome: 'disabled', outcomeAt: 7 });
    assert.equal(store.disabledStops().length, 1);
    for (let index = 0; index < 49; index += 1) store.addFindingNote(id, { at: index, by: 'ana', text: 'n' });
    assert.throws(() => store.addFindingNote(id, { at: 9, by: 'ana', text: 'one more' }), (error) => error.code === 'too_many_notes');
});

test('policy revisions are stored before they are sent and only ever grow', async (t) => {
    const { store, clock } = await open(t);
    assert.equal(store.policyFloor(), 0);
    store.recordPolicySent({ revision: 1, off: ['a/b'], scanPrivateHome: [], at: clock.now() });
    store.recordPolicySent({ revision: 2, off: [], scanPrivateHome: ['a/b'], at: clock.now() });
    assert.equal(store.policyFloor(), 2);
    store.raisePolicyFloor(40);
    store.raisePolicyFloor(10);
    assert.equal(store.policyFloor(), 40);
    assert.deepEqual(store.policySent(1).off, ['a/b']);
    assert.equal(store.policySent(3), null);
});

test('retention removes old rows by their own period and keeps findings that are still open', async (t) => {
    const { store, clock } = await open(t);
    const at = clock.now();
    const old = at - 410 * MS_DAY;
    store.addEvent({ at: at - 31 * MS_DAY, agent: 'a/b', kind: 'start', key: 'k' });
    store.addEvent({ at: at - 29 * MS_DAY, agent: 'a/b', kind: 'start', key: 'k' });
    store.addCounter('a/b', 'k', Math.floor((at - 31 * MS_DAY) / MS_HOUR), 5, 5);
    store.addCounter('a/b', 'k', Math.floor((at - 1 * MS_DAY) / MS_HOUR), 5, 5);
    store.addGap({ from: old, to: old, reason: 'overrun', scope: 'all', recordedAt: old });
    store.addGap({ from: at, to: at, reason: 'overrun', scope: 'all', recordedAt: at });
    store.addAudit({ at: old - 1000 * MS_DAY, actorId: 'x', actorName: 'x', action: 'old' });
    store.addAudit({ at, actorId: 'x', actorName: 'x', action: 'new' });
    const dismissed = store.upsertFinding({ agent: 'a/b', rule: 'R1', key: '1', severity: 'low', title: 'T', at: at - 500 * MS_DAY });
    store.setFindingStatus(dismissed.id, 'dismissed');
    store.upsertFinding({ agent: 'a/b', rule: 'R1', key: '2', severity: 'low', title: 'T', at: at - 500 * MS_DAY });
    store.upsertFinding({ agent: 'a/b', rule: 'R1', key: '3', severity: 'low', title: 'T', at: at - 1 * MS_DAY });
    store.insertKnown({ agent: 'a/b', key: 'k', exeKey: 'e', at: at - 900 * MS_DAY });
    const removed = store.retain(DEFAULT_SETTINGS.retention, at);
    assert.deepEqual(removed, { events: 1, counters: 1, gaps: 1, findings: 1, audit: 1 });
    assert.equal(store.countEvents(), 1);
    assert.equal(store.countFindings(), 2, 'the open finding of 500 days ago and the recent one stay');
    assert.equal(store.countKnown('a/b'), 1, 'known programs are permanent');
});

test('start and exit records are trimmed oldest first when the database passes its limit, and the space is returned', async (t) => {
    const limits = { databaseBytes: 3 * 1024 * 1024, reserveBytes: 1024 * 1024, maxKnownProgramsPerAgent: 5000 };
    const { store, clock } = await open(t, { limits, chunkRows: 2000 });
    store.transaction(() => {
        for (let index = 0; index < 60_000; index += 1) {
            store.addEvent({ at: clock.now() + index, agent: 'a/b', kind: index % 2 ? 'exit' : 'start', key: `key-${index % 50}`, name: 'program', pid: index, start: index, gen: 1 });
        }
    });
    store.upsertFinding({ agent: 'a/b', rule: 'R1', key: 'k', severity: 'high', title: 'T', at: clock.now() });
    const before = store.storageUsage();
    assert.ok(before.liveBytes > limits.databaseBytes - limits.reserveBytes, `the fill did not pass the soft limit (${before.liveBytes})`);
    const after = store.enforceLimit();
    assert.ok(after.liveBytes < limits.databaseBytes - limits.reserveBytes, `still over: ${after.liveBytes}`);
    assert.equal(after.state, 'ok');
    assert.ok(store.countEvents() > 0 && store.countEvents() < 60_000, 'only the oldest records went');
    assert.equal(store.listEvents({ limit: 1 })[0].pid, 59_999, 'the newest record stayed');
    assert.equal(store.countFindings(), 1, 'findings are never deleted by the limit');
    assert.equal(store.eventsAllowed(), true);
});

test('when findings and audit entries alone fill the limit, records stop, a transition is reported, and findings are still written', async (t) => {
    const limits = { databaseBytes: 3 * 1024 * 1024, reserveBytes: 1024 * 1024, maxKnownProgramsPerAgent: 5000 };
    const { store, clock } = await open(t, { limits });
    store.addEvent({ at: clock.now(), agent: 'a/b', kind: 'start', key: 'k' });
    store.transaction(() => {
        for (let index = 0; index < 700; index += 1) {
            store.upsertFinding({ agent: 'a/b', rule: 'R1', key: `k${index}`, severity: 'low', title: 'T', facts: { filler: 'x'.repeat(4000) }, at: clock.now() });
        }
    });
    const result = store.enforceLimit();
    assert.equal(result.state, 'nearly-full');
    assert.equal(result.transition, 'nearly-full');
    assert.equal(store.eventsAllowed(), false);
    assert.equal(store.countEvents(), 0, 'every record was given up first');
    assert.equal(store.countFindings(), 700, 'no finding was removed');
    assert.equal(store.enforceLimit().transition, null, 'the transition is reported once');
    // The reserve still takes a finding and an audit entry.
    assert.equal(store.upsertFinding({ agent: 'a/b', rule: 'monitor-storage-nearly-full', key: 'storage', severity: 'high', title: 'T', at: clock.now() }).created, true);
    store.addAudit({ at: clock.now(), actorId: 'a', actorName: 'a', action: 'x' });
    // Space is freed again (old dismissed findings expire): the state returns to ok.
    for (const finding of store.listFindings({ limit: 500 })) store.setFindingStatus(finding.id, 'dismissed');
    for (const finding of store.listFindings({ limit: 500, status: 'dismissed' })) store.setFindingStatus(finding.id, 'dismissed');
    store.retain({ ...DEFAULT_SETTINGS.retention, findingsDays: 1 }, clock.now() + 5 * MS_DAY);
    assert.equal(store.enforceLimit().state, 'ok');
    assert.equal(store.eventsAllowed(), true);
});

test('the size that counts is live pages plus the log, not the file: deleting rows frees pages that the file still holds', async (t) => {
    const { store, clock, file } = await open(t, { limits: { ...LIMITS } });
    store.transaction(() => {
        for (let index = 0; index < 30_000; index += 1) store.addEvent({ at: clock.now(), agent: 'a/b', kind: 'start', key: `key-${index}`, name: 'p', pid: index, start: index, gen: 1 });
    });
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const full = store.storageUsage();
    store.db.exec('DELETE FROM events');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const emptied = store.storageUsage();
    assert.ok(emptied.liveBytes < full.liveBytes / 2, 'the live size fell at once');
    assert.ok(fs.statSync(file).size > emptied.liveBytes, 'the file itself is still larger than the live pages');
    store.reclaim();
    assert.ok(fs.statSync(file).size < full.liveBytes / 2, 'the incremental vacuum returned the space');
});

test('legacy known-program rows survive the script unavailable migration', async (t) => {
    const directory = await tempDir(t);
    const file = path.join(directory, 'old.sqlite');
    let store = openStore({ path: file });
    store.insertKnown({ agent: 'a/b', key: 'old', exeKey: 'exe=path:/x', name: 'x', exePath: '/x', at: 123 });
    store.db.exec("ALTER TABLE known_programs DROP COLUMN script_unavailable; DELETE FROM schema_migrations WHERE name = 'core-007-known-script-unavailable'");
    store.close();
    store = openStore({ path: file });
    t.after(() => store.close());
    const row = store.getKnown('a/b', 'old');
    assert.equal(row.firstSeen, 123);
    assert.equal(row.scriptUnavailable, null);
    store.insertKnown({ agent: 'a/b', key: 'new', exeKey: 'exe=path:/x', name: 'x', exePath: '/x', scriptUnavailable: 'too-large', at: 124 });
    assert.equal(store.getKnown('a/b', 'new').scriptUnavailable, 'too-large');
});
