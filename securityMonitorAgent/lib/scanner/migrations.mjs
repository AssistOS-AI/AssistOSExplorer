// The tables of the scanner (Phase 4), appended to the core schema as `PHASE_MIGRATIONS` (lib/migrations.mjs) or passed to
// `openStore({ migrations })`. Only the core process opens the database, so the scanner worker never sees these tables.
//
//   scan_results       what a scan found, by fingerprint and rule-set version: the cache (plan 4.3 step 4). Only a scan that
//                      ran to its end is stored; a fetch that failed is a fact about one program and is not cached.
//   evidence           one row per kept copy (the file is named by its fingerprint); `context` is what a re-scan needs to
//                      raise a finding for it: agent, program, owner, dedupe key.
//   evidence_findings  which findings a copy is tied to; a copy tied to an open finding is never evicted.
//   scan_queue         the fetches that are waiting or leased, one row per fingerprint and kind of file, written when a
//                      job is queued and removed with its final outcome; the core reloads it in `scans.start()`.
//   scan_gap_queue     the programs whose file missed the queue (queue full, busy limit, reload overflow), oldest first, so
//                      that they are asked for again when there is room, also after a restart of the core.
//   scan_entries       the three scan entries (private data location, could not be scanned, scan unavailable) where the
//                      baseline treats them as "recorded, no finding" (relaxed agents, nested programs, exec sessions,
//                      programs on the normal list).
export const SCANNER_MIGRATIONS = Object.freeze([
    Object.freeze({
        name: 'scanner-001-scans-evidence',
        sql: `
CREATE TABLE scan_results (
    sha256 TEXT NOT NULL,
    rules_version TEXT NOT NULL,
    scanned_at INTEGER NOT NULL,
    bytes INTEGER,
    matches TEXT NOT NULL,
    PRIMARY KEY (sha256, rules_version)
) WITHOUT ROWID;
CREATE INDEX scan_results_at ON scan_results (scanned_at);
CREATE TABLE evidence (
    sha256 TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    stored_at INTEGER NOT NULL,
    touched_at INTEGER NOT NULL,
    rules_version TEXT,
    which TEXT,
    context TEXT
) WITHOUT ROWID;
CREATE INDEX evidence_stored ON evidence (stored_at);
CREATE TABLE evidence_findings (
    finding_id INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (finding_id, sha256)
) WITHOUT ROWID;
CREATE INDEX evidence_findings_sha ON evidence_findings (sha256);
CREATE TABLE scan_entries (
    agent TEXT NOT NULL,
    key TEXT NOT NULL,
    which TEXT NOT NULL,
    kind TEXT NOT NULL,
    sha256 TEXT,
    detail TEXT,
    count INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (agent, key, which, kind)
) WITHOUT ROWID;
CREATE INDEX scan_entries_last ON scan_entries (last_at);`,
    }),
    Object.freeze({
        name: 'scanner-002-scan-queue',
        sql: `
CREATE TABLE scan_queue (
    job_key TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    which TEXT NOT NULL,
    refetch INTEGER NOT NULL DEFAULT 0,
    enqueued_at INTEGER NOT NULL,
    requesters TEXT NOT NULL
);`,
    }),
    Object.freeze({
        name: 'scanner-003-scan-gap-queue',
        sql: `
CREATE TABLE scan_gap_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256 TEXT NOT NULL,
    which TEXT NOT NULL,
    reason TEXT NOT NULL,
    at INTEGER NOT NULL,
    requester TEXT NOT NULL
);
CREATE INDEX scan_gap_queue_at ON scan_gap_queue (at);`,
    }),
]);
