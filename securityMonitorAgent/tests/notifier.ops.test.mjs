import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCsvMailClient } from '../lib/notifier/csvMailClient.mjs';
import { applyNotifierMigrations, NOTIFIER_MIGRATION_SQL, NOTIFIER_MIGRATIONS } from '../lib/notifier/migrations.mjs';
import { newEntry } from '../lib/notifier/outbox.mjs';
import { createNotifierProcess } from '../lib/notifier/process.mjs';
import { createFakeClock, createMemoryFindingsSource, createStubCsvMail, makeFinding, runFor } from '../lib/notifier/testing.mjs';
import { INTERNAL_NOTIFY_OPS, notifyOps, readNotifierHealth } from '../lib/ops/notify.mjs';

// What the notifier process sees: core's ops behind a JSON round trip, with a real SQLite database inside core.
function loopback() {
    const db = new DatabaseSync(':memory:');
    applyNotifierMigrations(db);
    const clock = createFakeClock();
    const stub = createStubCsvMail({ clock });
    const source = createMemoryFindingsSource();
    const settings = { email: { recipients: ['one@example.org'] } };
    const ctx = { store: { db }, getSettings: () => settings, notifyFindings: source, actor: { kind: 'internal' } };
    const calls = [];
    const ipc = {
        async call(op, args) {
            calls.push(op);
            const handler = notifyOps[op];
            if (!handler) throw Object.assign(new Error(`unknown op ${op}`), { code: 'unknown_op' });
            const result = await handler(JSON.parse(JSON.stringify(args ?? {})), ctx);
            return JSON.parse(JSON.stringify(result ?? null));
        },
    };
    const csvMail = createCsvMailClient({ createAgentClient: stub.createAgentClient });
    return { db, clock, stub, source, settings, ctx, ipc, calls, csvMail, make: () => createNotifierProcess({ ipc, csvMail, clock }) };
}

test('the notifier process works through core\'s ops only: outbox rows, finding states and health land in the database', async () => {
    const l = loopback();
    const notifier = l.make();
    l.source.add(makeFinding({ id: 'i1', firstAt: l.clock.now() }));
    await runFor(notifier, l.clock, 30_000);
    assert.equal(l.stub.sent.length, 1);
    const row = l.db.prepare('SELECT delivery_id, kind, state, agent, finding_ids FROM notify_outbox').get();
    assert.equal(row.state, 'sent');
    assert.equal(row.kind, 'alert');
    assert.deepEqual(JSON.parse(row.finding_ids), ['i1']);
    assert.equal(l.db.prepare('SELECT disposition FROM notify_seen WHERE finding_id = ?').get('i1').disposition, 'alert');
    assert.equal(l.source.emailState('i1'), 'sent');
    const health = await readNotifierHealth(l.ctx);
    assert.equal(health.enabled, true);
    assert.deepEqual(health.warnings, []);
    assert.ok(l.calls.every((op) => INTERNAL_NOTIFY_OPS.includes(op)), 'the process uses only the internal notify ops');
});

test('security_monitor_notify_status shows the banner flags and the newest outbox rows without message text', async () => {
    const l = loopback();
    l.stub.connected = false;
    const notifier = l.make();
    l.source.add(makeFinding({ id: 'i2', firstAt: l.clock.now() }));
    await runFor(notifier, l.clock, 30_000);
    const status = await notifyOps.security_monitor_notify_status({}, l.ctx);
    assert.ok(status.health.warnings.some((warning) => warning.code === 'csvmail_not_connected'));
    assert.equal(status.entries.length, 1);
    assert.equal(status.entries[0].state, 'not_connected');
    assert.ok(!('body' in status.entries[0]));
    assert.ok(!INTERNAL_NOTIFY_OPS.includes('security_monitor_notify_status'));
});

test('a restart of the process (new notifier, same database) resubmits through the ops with the stored delivery id', async () => {
    const l = loopback();
    l.stub.crashAfterNextAccept = true;
    const first = l.make();
    l.source.add(makeFinding({ id: 'i3', firstAt: l.clock.now() }));
    await first.tick();
    const stored = l.db.prepare('SELECT delivery_id, state FROM notify_outbox').get();
    assert.equal(stored.state, 'pending');
    const second = l.make();
    l.clock.advance(1000);
    await second.tick();
    assert.deepEqual(l.stub.calls.map((call) => call.outcome), ['sent', 'replayed']);
    assert.equal(l.db.prepare('SELECT state FROM notify_outbox').get().state, 'sent');
    assert.equal(l.db.prepare('SELECT COUNT(*) AS n FROM notify_outbox').get().n, 1);
});

test('ops refuse malformed entries and never change a stored message text', async () => {
    const l = loopback();
    const good = newEntry({ deliveryId: 'secmon-t-alert-1', kind: 'alert', agent: 'a', now: 1, recipients: ['one@example.org'], subject: 's', body: 'b', findingIds: ['x'] });
    const insert = (entry, seen) => notifyOps.notify_outbox_insert({ entry, seen }, l.ctx);
    await assert.rejects(insert({ ...good, deliveryId: 'bad id' }), { code: 'bad_request' });
    await assert.rejects(insert({ ...good, kind: 'x' }), { code: 'bad_request' });
    await assert.rejects(insert({ ...good, recipients: Array.from({ length: 11 }, (_, i) => `a${i}@example.org`) }), { code: 'bad_request' });
    await assert.rejects(insert({ ...good, subject: 's'.repeat(201) }), { code: 'bad_request' });
    await assert.rejects(insert({ ...good, body: 'b'.repeat(20_001) }), { code: 'bad_request' });
    await assert.rejects(insert({ ...good, extra: 1 }), { code: 'bad_request' });
    const stored = await insert(good, { findingId: 'x', disposition: 'alert', deliveryId: good.deliveryId, agent: 'a', at: 1 });
    assert.equal(stored.duplicate, false);
    assert.equal((await insert(good)).duplicate, true, 'the same delivery id is stored once');
    await assert.rejects(notifyOps.notify_outbox_update({ deliveryId: good.deliveryId, patch: { body: 'other' } }, l.ctx), { code: 'bad_request' });
    await assert.rejects(notifyOps.notify_outbox_update({ deliveryId: good.deliveryId, patch: { state: 'bogus' } }, l.ctx), { code: 'bad_request' });
    await assert.rejects(notifyOps.notify_outbox_update({ deliveryId: 'missing', patch: { note: 'x' } }, l.ctx));
    const updated = await notifyOps.notify_outbox_update({ deliveryId: good.deliveryId, patch: { state: 'sent', results: { 'one@example.org': 'accepted' }, deliveryId: 'ignored' } }, l.ctx);
    assert.equal(updated.deliveryId, good.deliveryId);
    assert.equal(updated.state, 'sent');
});

test('the insert of an entry and its finding record is one transaction', async () => {
    const l = loopback();
    const entry = newEntry({ deliveryId: 'secmon-t-alert-2', kind: 'alert', agent: 'a', now: 1, recipients: ['one@example.org'], subject: 's', body: 'b', findingIds: ['y'] });
    await assert.rejects(notifyOps.notify_outbox_insert({ entry, seen: { findingId: 'y', disposition: 'alert', at: 'not a number' } }, l.ctx));
    assert.equal(l.db.prepare('SELECT COUNT(*) AS n FROM notify_outbox').get().n, 0);
    assert.equal(l.db.prepare('SELECT COUNT(*) AS n FROM notify_seen').get().n, 0);
});

test('migrations: idempotent, listed in order, also available as plain SQL', () => {
    const db = new DatabaseSync(':memory:');
    applyNotifierMigrations(db);
    applyNotifierMigrations(db);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(tables, ['notify_kv', 'notify_outbox', 'notify_seen']);
    assert.equal(NOTIFIER_MIGRATIONS.length, NOTIFIER_MIGRATION_SQL.length);
    assert.deepEqual(NOTIFIER_MIGRATION_SQL, NOTIFIER_MIGRATIONS.map((m) => m.sql));
});

test('source ops fail clearly while core has not supplied a findings source or settings', async () => {
    await assert.rejects(notifyOps.notify_findings_new({ since: 0 }, {}), { code: 'not_ready' });
    await assert.rejects(notifyOps.notify_settings_get({}, {}), { code: 'not_ready' });
    await assert.rejects(notifyOps.notify_kv_get({ key: 'x' }, {}), { code: 'not_ready' });
});

test('retention: final entries and old finding records are pruned, active ones never', async () => {
    const l = loopback();
    const base = { kind: 'alert', agent: 'a', recipients: ['one@example.org'], subject: 's', body: 'b' };
    await notifyOps.notify_outbox_insert({ entry: { ...newEntry({ ...base, deliveryId: 'old-final', now: 1 }), state: 'sent', updatedAt: 1 },
        seen: { findingId: 'f-old', disposition: 'alert', at: 1 } }, l.ctx);
    await notifyOps.notify_outbox_insert({ entry: { ...newEntry({ ...base, deliveryId: 'old-active', now: 1 }), state: 'deferred', updatedAt: 1 } }, l.ctx);
    const pruned = await notifyOps.notify_outbox_prune({ before: 1000 }, l.ctx);
    assert.deepEqual(pruned, { entries: 1, seen: 1 });
    assert.equal((await notifyOps.notify_outbox_get({ deliveryId: 'old-active' }, l.ctx)).state, 'deferred');
});

test('N2: prune keeps the finding records it is told to keep (over IPC, in SQLite), and `pruneSeen: false` leaves every record alone', async () => {
    const l = loopback();
    for (const id of ['open-1', 'open-2~abcdef012345', 'closed-1']) await notifyOps.notify_seen_mark({ record: { findingId: id, disposition: 'held', at: 1 } }, l.ctx);
    await notifyOps.notify_seen_mark({ record: { findingId: 'young', disposition: 'held', at: 5000 } }, l.ctx);
    const ipcLike = JSON.parse(JSON.stringify({ before: 1000, keepSeen: ['open-1', 'open-2~abcdef012345'] }));
    assert.deepEqual(await notifyOps.notify_outbox_prune(ipcLike, l.ctx), { entries: 0, seen: 1 });
    const ids = l.db.prepare('SELECT finding_id FROM notify_seen ORDER BY finding_id').all().map((row) => row.finding_id);
    assert.deepEqual(ids, ['open-1', 'open-2~abcdef012345', 'young']);
    assert.deepEqual(await notifyOps.notify_outbox_prune({ before: 1000, pruneSeen: false }, l.ctx), { entries: 0, seen: 0 });
    // Without either, the old behaviour stays: every record older than `before` goes.
    assert.deepEqual(await notifyOps.notify_outbox_prune({ before: 1000 }, l.ctx), { entries: 0, seen: 2 });
    assert.deepEqual(l.db.prepare('SELECT finding_id FROM notify_seen').all().map((row) => row.finding_id), ['young']);
});

test('N2: the prune arguments are checked: keepSeen must be a list of strings, and a long list is accepted in full', async () => {
    const l = loopback();
    await notifyOps.notify_seen_mark({ record: { findingId: 'a', disposition: 'held', at: 1 } }, l.ctx);
    await assert.rejects(notifyOps.notify_outbox_prune({ before: 1000, keepSeen: 'a' }, l.ctx), { code: 'bad_request' });
    await assert.rejects(notifyOps.notify_outbox_prune({ before: 1000, keepSeen: [1] }, l.ctx), { code: 'bad_request' });
    const many = Array.from({ length: 5000 }, (_, i) => `k${i}`);
    many.push('a');
    assert.deepEqual(await notifyOps.notify_outbox_prune({ before: 1000, keepSeen: many }, l.ctx), { entries: 0, seen: 0 });
});
