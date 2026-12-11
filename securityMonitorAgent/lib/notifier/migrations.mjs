// The notifier's tables, owned by the core process (the only one that opens the database). Core appends
// NOTIFIER_MIGRATIONS to its ordered migration list. Statements are idempotent, so a repeated run changes nothing.

export const NOTIFIER_MIGRATIONS = Object.freeze([
    Object.freeze({
        name: 'notifier-001-outbox',
        sql: `
CREATE TABLE IF NOT EXISTS notify_outbox (
    delivery_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    agent TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    next_attempt_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    submit_id TEXT NOT NULL,
    recipients TEXT NOT NULL,
    results TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    finding_ids TEXT NOT NULL,
    note TEXT,
    deferred_until INTEGER,
    synced_state TEXT,
    has_uncertain INTEGER NOT NULL DEFAULT 0,
    final_at INTEGER
);
CREATE INDEX IF NOT EXISTS notify_outbox_state ON notify_outbox(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS notify_outbox_agent ON notify_outbox(kind, agent, created_at);
CREATE TABLE IF NOT EXISTS notify_seen (
    finding_id TEXT PRIMARY KEY,
    disposition TEXT NOT NULL,
    delivery_id TEXT,
    agent TEXT,
    at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notify_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);`,
    }),
]);

// The same statements as plain strings, for a migration list that holds SQL text.
export const NOTIFIER_MIGRATION_SQL = Object.freeze(NOTIFIER_MIGRATIONS.map((migration) => migration.sql));

export function applyNotifierMigrations(db) {
    for (const migration of NOTIFIER_MIGRATIONS) db.exec(migration.sql);
}
