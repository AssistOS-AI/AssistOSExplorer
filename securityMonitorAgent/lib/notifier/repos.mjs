import { ENTRY_KEYS } from './outbox.mjs';

// The outbox repository interface (every method async):
//   insertEntry(entry, seen?)        -> { entry, duplicate }   entry and its finding record are written together
//   getEntry(deliveryId)             -> entry | null
//   updateEntry(deliveryId, patch)   -> entry                  only ENTRY_KEYS are applied
//   listEntries({ states, kind, agent, limit, newestFirst })
//   markSeen(record)                 -> boolean (true when it was new)
//   getSeen(findingIds)              -> { [findingId]: { findingId, disposition, deliveryId, agent, at } }
//   kvGet(key) / kvSet(key, value)   JSON values
//   prune({ before, keepSeen?, pruneSeen? }) -> { entries, seen }   final entries and finding records older than `before`;
//                                    the records named in `keepSeen` (identities of open findings) stay, and
//                                    `pruneSeen: false` leaves every finding record alone
// Three implementations share it: memory (tests), SQL (inside core, which alone opens the database) and IPC (the
// notifier process, which asks core's notify_* ops, see repoOps below).

// Operation names the IPC repository sends and core's handlers answer (lib/ops/notify.mjs).
export const REPO_OPS = Object.freeze({
    insertEntry: 'notify_outbox_insert',
    getEntry: 'notify_outbox_get',
    updateEntry: 'notify_outbox_update',
    listEntries: 'notify_outbox_list',
    markSeen: 'notify_seen_mark',
    getSeen: 'notify_seen_get',
    kvGet: 'notify_kv_get',
    kvSet: 'notify_kv_set',
    prune: 'notify_outbox_prune',
});

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const FINAL = new Set(['sent', 'partial', 'failed']);

function pickPatch(patch) {
    const out = {};
    for (const key of ENTRY_KEYS) if (key !== 'deliveryId' && key !== 'createdAt' && key in (patch || {})) out[key] = patch[key];
    return out;
}

function matches(entry, { states, kind, agent }) {
    if (states && !states.includes(entry.state)) return false;
    if (kind && entry.kind !== kind) return false;
    if (agent !== undefined && agent !== null && entry.agent !== agent) return false;
    return true;
}

const cleanLimit = (limit) => Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));

export function createMemoryRepo() {
    const entries = new Map();
    const seen = new Map();
    const kv = new Map();
    return {
        entries,
        async insertEntry(entry, seenRecord = null) {
            if (entries.has(entry.deliveryId)) return { entry: clone(entries.get(entry.deliveryId)), duplicate: true };
            entries.set(entry.deliveryId, clone(entry));
            if (seenRecord && !seen.has(seenRecord.findingId)) seen.set(seenRecord.findingId, clone(seenRecord));
            return { entry: clone(entry), duplicate: false };
        },
        async getEntry(deliveryId) { return clone(entries.get(deliveryId)) ?? null; },
        async updateEntry(deliveryId, patch) {
            const current = entries.get(deliveryId);
            if (!current) throw new Error(`outbox entry not found: ${deliveryId}`);
            Object.assign(current, clone(pickPatch(patch)));
            return clone(current);
        },
        async listEntries(filter = {}) {
            const rows = [...entries.values()].filter((entry) => matches(entry, filter));
            rows.sort((a, b) => (a.createdAt - b.createdAt) || (a.deliveryId < b.deliveryId ? -1 : 1));
            if (filter.newestFirst) rows.reverse();
            return clone(rows.slice(0, cleanLimit(filter.limit)));
        },
        async markSeen(record) {
            if (seen.has(record.findingId)) return false;
            seen.set(record.findingId, clone(record));
            return true;
        },
        async getSeen(ids) {
            const out = {};
            for (const id of ids || []) if (seen.has(id)) out[id] = clone(seen.get(id));
            return out;
        },
        async kvGet(key) { return kv.has(key) ? clone(kv.get(key)) : null; },
        async kvSet(key, value) { kv.set(key, clone(value)); },
        async prune({ before, keepSeen, pruneSeen = true }) {
            let removedEntries = 0;
            let removedSeen = 0;
            const keep = new Set(Array.isArray(keepSeen) ? keepSeen : []);
            for (const [id, entry] of entries) if (FINAL.has(entry.state) && entry.updatedAt < before) { entries.delete(id); removedEntries += 1; }
            if (pruneSeen !== false) for (const [id, record] of seen) if (record.at < before && !keep.has(id)) { seen.delete(id); removedSeen += 1; }
            return { entries: removedEntries, seen: removedSeen };
        },
    };
}

// ---------------------------------------------------------------------------------------------------------------------
const toJson = (value) => JSON.stringify(value ?? null);
const fromJson = (text, fallback) => { try { return text === null || text === undefined ? fallback : JSON.parse(text); } catch { return fallback; } };

function rowToEntry(row) {
    return {
        deliveryId: row.delivery_id,
        kind: row.kind,
        state: row.state,
        agent: row.agent ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        nextAttemptAt: row.next_attempt_at ?? null,
        attempts: row.attempts,
        submitId: row.submit_id,
        recipients: fromJson(row.recipients, []),
        results: fromJson(row.results, {}),
        subject: row.subject,
        body: row.body,
        findingIds: fromJson(row.finding_ids, []),
        note: row.note ?? null,
        deferredUntil: row.deferred_until ?? null,
        syncedState: row.synced_state ?? null,
        hasUncertain: row.has_uncertain === 1,
        finalAt: row.final_at ?? null,
    };
}

const COLUMN = Object.freeze({
    kind: 'kind', state: 'state', agent: 'agent', updatedAt: 'updated_at', nextAttemptAt: 'next_attempt_at', attempts: 'attempts',
    submitId: 'submit_id', recipients: 'recipients', results: 'results', subject: 'subject', body: 'body',
    findingIds: 'finding_ids', note: 'note', deferredUntil: 'deferred_until', syncedState: 'synced_state', hasUncertain: 'has_uncertain',
    finalAt: 'final_at',
});
const JSON_KEYS = new Set(['recipients', 'results', 'findingIds']);

function columnValue(key, value) {
    if (JSON_KEYS.has(key)) return toJson(value);
    if (key === 'hasUncertain') return value ? 1 : 0;
    return value === undefined ? null : value;
}

// `db` is a node:sqlite DatabaseSync (prepare/exec). Core passes its own connection; no other process may. When core
// has a re-entrant transaction helper (store.transaction), pass it so an insert inside a larger transaction nests.
export function createSqlRepo(db, { transaction = null } = {}) {
    const tx = (fn) => {
        if (transaction) return transaction(fn);
        db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; } catch (error) { try { db.exec('ROLLBACK'); } catch { /* keep the original error */ } throw error; }
    };
    const get = (id) => { const row = db.prepare('SELECT * FROM notify_outbox WHERE delivery_id = ?').get(id); return row ? rowToEntry(row) : null; };
    return {
        async insertEntry(entry, seenRecord = null) {
            return tx(() => {
                const existing = get(entry.deliveryId);
                if (existing) return { entry: existing, duplicate: true };
                db.prepare(`INSERT INTO notify_outbox (delivery_id, kind, state, agent, created_at, updated_at, next_attempt_at, attempts,
                    submit_id, recipients, results, subject, body, finding_ids, note, deferred_until, synced_state,
                    has_uncertain, final_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
                    entry.deliveryId, entry.kind, entry.state, entry.agent ?? null, entry.createdAt, entry.updatedAt,
                    entry.nextAttemptAt ?? null, entry.attempts, entry.submitId, toJson(entry.recipients),
                    toJson(entry.results), entry.subject, entry.body, toJson(entry.findingIds), entry.note ?? null,
                    entry.deferredUntil ?? null, entry.syncedState ?? null, entry.hasUncertain ? 1 : 0, entry.finalAt ?? null);
                if (seenRecord) {
                    db.prepare('INSERT OR IGNORE INTO notify_seen (finding_id, disposition, delivery_id, agent, at) VALUES (?,?,?,?,?)')
                        .run(seenRecord.findingId, seenRecord.disposition, seenRecord.deliveryId ?? null, seenRecord.agent ?? null, seenRecord.at);
                }
                return { entry: get(entry.deliveryId), duplicate: false };
            });
        },
        async getEntry(deliveryId) { return get(deliveryId); },
        async updateEntry(deliveryId, patch) {
            const fields = pickPatch(patch);
            const keys = Object.keys(fields).filter((key) => COLUMN[key]);
            if (keys.length) {
                const result = db.prepare(`UPDATE notify_outbox SET ${keys.map((key) => `${COLUMN[key]} = ?`).join(', ')} WHERE delivery_id = ?`)
                    .run(...keys.map((key) => columnValue(key, fields[key])), deliveryId);
                if (!result.changes) throw new Error(`outbox entry not found: ${deliveryId}`);
            }
            const entry = get(deliveryId);
            if (!entry) throw new Error(`outbox entry not found: ${deliveryId}`);
            return entry;
        },
        async listEntries(filter = {}) {
            const where = [];
            const params = [];
            if (Array.isArray(filter.states) && filter.states.length) { where.push(`state IN (${filter.states.map(() => '?').join(',')})`); params.push(...filter.states); }
            if (filter.kind) { where.push('kind = ?'); params.push(filter.kind); }
            if (filter.agent !== undefined && filter.agent !== null) { where.push('agent = ?'); params.push(filter.agent); }
            const order = filter.newestFirst ? 'DESC' : 'ASC';
            const sql = `SELECT * FROM notify_outbox ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ${order}, delivery_id ${order} LIMIT ?`;
            return db.prepare(sql).all(...params, cleanLimit(filter.limit)).map(rowToEntry);
        },
        async markSeen(record) {
            const result = db.prepare('INSERT OR IGNORE INTO notify_seen (finding_id, disposition, delivery_id, agent, at) VALUES (?,?,?,?,?)')
                .run(record.findingId, record.disposition, record.deliveryId ?? null, record.agent ?? null, record.at);
            return result.changes > 0;
        },
        async getSeen(ids) {
            const out = {};
            const list = [...new Set(ids || [])];
            for (let i = 0; i < list.length; i += 200) {
                const chunk = list.slice(i, i + 200);
                const rows = db.prepare(`SELECT * FROM notify_seen WHERE finding_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
                for (const row of rows) out[row.finding_id] = { findingId: row.finding_id, disposition: row.disposition, deliveryId: row.delivery_id, agent: row.agent, at: row.at };
            }
            return out;
        },
        async kvGet(key) { const row = db.prepare('SELECT value FROM notify_kv WHERE key = ?').get(key); return row ? fromJson(row.value, null) : null; },
        async kvSet(key, value) {
            db.prepare('INSERT INTO notify_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, toJson(value));
        },
        async prune({ before, keepSeen, pruneSeen = true }) {
            const entries = db.prepare("DELETE FROM notify_outbox WHERE state IN ('sent','partial','failed') AND updated_at < ?").run(before).changes;
            let seenRows = 0;
            if (pruneSeen !== false) {
                seenRows = Array.isArray(keepSeen) && keepSeen.length
                    ? db.prepare('DELETE FROM notify_seen WHERE at < ? AND finding_id NOT IN (SELECT value FROM json_each(?))').run(before, JSON.stringify(keepSeen)).changes
                    : db.prepare('DELETE FROM notify_seen WHERE at < ?').run(before).changes;
            }
            return { entries: Number(entries), seen: Number(seenRows) };
        },
    };
}

// `call(op, args)` is the notifier process's IPC client: it resolves with the handler's result or rejects with the error
// core answered.
export function createIpcRepo({ call }) {
    const ask = (method, args) => call(REPO_OPS[method], args);
    return {
        insertEntry: (entry, seen = null) => ask('insertEntry', { entry, seen }),
        getEntry: (deliveryId) => ask('getEntry', { deliveryId }),
        updateEntry: (deliveryId, patch) => ask('updateEntry', { deliveryId, patch }),
        listEntries: (filter = {}) => ask('listEntries', filter),
        markSeen: (record) => ask('markSeen', { record }),
        getSeen: (ids) => ask('getSeen', { ids }),
        kvGet: (key) => ask('kvGet', { key }),
        kvSet: (key, value) => ask('kvSet', { key, value }),
        prune: (args) => ask('prune', args),
    };
}
