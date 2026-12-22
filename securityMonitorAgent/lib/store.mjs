// The Security Monitor's database (plan 4.3 "Storage"). Only the core process opens it. SQLite in WAL mode with
// incremental auto-vacuum, set before the first table exists. Migrations are an ordered array: later phases append
// their own entries (`openStore({ migrations: [...] })`), each applied once by name.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { fail } from './errors.mjs';
import { COMMAND_RULES } from './rules.mjs';
import { DEFAULT_SETTINGS, LIMITS, MS_DAY, MS_HOUR, POLICY_FLOOR_MAX, agentDefaults, normalizeSettings } from './settings.mjs';

export const CORE_MIGRATIONS = Object.freeze([
    Object.freeze({
        name: 'core-001-schema',
        sql: `
CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE agents (
    agent TEXT PRIMARY KEY,
    monitoring INTEGER NOT NULL DEFAULT 1,
    monitoring_changed_at INTEGER,
    monitoring_changed_by TEXT,
    mode TEXT NOT NULL DEFAULT 'strict',
    exceptions TEXT NOT NULL DEFAULT '[]',
    r6_enabled INTEGER NOT NULL DEFAULT 1,
    scan_private_home INTEGER NOT NULL DEFAULT 0,
    first_seen INTEGER,
    last_seen INTEGER,
    learning_until INTEGER,
    learning_reason TEXT,
    image_ref TEXT,
    image_id TEXT,
    last_reinstall_at INTEGER
) WITHOUT ROWID;
CREATE TABLE known_programs (
    agent TEXT NOT NULL,
    key TEXT NOT NULL,
    exe_key TEXT NOT NULL,
    name TEXT,
    exe_path TEXT,
    exe_sha256 TEXT,
    script_path TEXT,
    script_sha256 TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (agent, key)
) WITHOUT ROWID;
CREATE TABLE counters (
    agent TEXT NOT NULL,
    key TEXT NOT NULL,
    hour INTEGER NOT NULL,
    starts INTEGER NOT NULL DEFAULT 0,
    exits INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent, key, hour)
) WITHOUT ROWID;
CREATE INDEX counters_hour ON counters (hour);
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    agent TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT,
    name TEXT,
    pid INTEGER,
    start INTEGER,
    gen INTEGER
);
CREATE INDEX events_at ON events (at);
CREATE TABLE gaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    epoch TEXT,
    seq INTEGER,
    from_at INTEGER,
    to_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    scope TEXT NOT NULL,
    detail TEXT,
    recorded_at INTEGER NOT NULL
);
CREATE INDEX gaps_to ON gaps (to_at);
CREATE TABLE findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL,
    rule TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    severity TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    title TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    program TEXT,
    owner TEXT,
    facts TEXT,
    scan TEXT,
    ai TEXT,
    email TEXT,
    notes TEXT NOT NULL DEFAULT '[]',
    stop TEXT,
    UNIQUE (agent, rule, dedupe_key)
);
CREATE INDEX findings_status ON findings (status, severity, last_at);
CREATE INDEX findings_last ON findings (last_at);
CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    action TEXT NOT NULL,
    subject TEXT,
    detail TEXT
);
CREATE INDEX audit_at ON audit (at);
CREATE TABLE policy_sent (
    revision INTEGER PRIMARY KEY,
    off TEXT NOT NULL,
    scan_private_home TEXT NOT NULL,
    at INTEGER NOT NULL
);`,
    }),
    // `event` names the occurrence a recurring health or security finding stands for (a revision, a holder set, a stop):
    // a new one reopens the finding. `context` holds what the AI input reads besides the finding itself.
    Object.freeze({
        name: 'core-002-finding-event',
        sql: `
ALTER TABLE findings ADD COLUMN event TEXT;
ALTER TABLE findings ADD COLUMN context TEXT;`,
    }),
    // The time from which a finding counts as news for the notifier: set when it is reopened by a new event or its severity goes up.
    Object.freeze({
        name: 'core-004-finding-notify-at',
        sql: 'ALTER TABLE findings ADD COLUMN notify_at INTEGER;',
    }),
    // Calls made to the model per UTC day (plan 4.3 "AI second opinion", daily budget).
    Object.freeze({
        name: 'core-003-ai-budget',
        sql: 'CREATE TABLE ai_budget (day TEXT PRIMARY KEY, calls INTEGER NOT NULL) WITHOUT ROWID;',
    }),
    // Why a known program has no executable fingerprint: null when its answer had not come by the settle time, else the
    // Router's final `unavailable` reason (too-large, budget, queue-full, ...). Only the first kind is upgraded silently.
    Object.freeze({
        name: 'core-005-known-exe-unavailable',
        sql: 'ALTER TABLE known_programs ADD COLUMN exe_unavailable TEXT;',
    }),
    // Keys written before the script part carried the published path of a non-`found` script (`script=exited-before-read`)
    // are marked `:legacy`; the first run that matches one rewrites it to that run's path (lib/baseline.mjs legacyKeyOf).
    Object.freeze({
        name: 'core-006-legacy-script-keys',
        up(db) {
            const update = db.prepare('UPDATE OR IGNORE known_programs SET key = ? WHERE agent = ? AND key = ?');
            for (const row of db.prepare('SELECT agent, key FROM known_programs').all()) {
                const at = row.key.lastIndexOf('|script=');
                if (at < 0) continue;
                const part = row.key.slice(at + '|script='.length);
                if (part.includes(':') || ['none', 'ambiguous', 'withheld'].includes(part)) continue;
                update.run(`${row.key}:legacy`, row.agent, row.key);
            }
        },
    }),
    Object.freeze({
        name: 'core-007-known-script-unavailable',
        sql: 'ALTER TABLE known_programs ADD COLUMN script_unavailable TEXT;',
    }),
    Object.freeze({
        name: 'core-008-disk-metrics-policy',
        sql: "ALTER TABLE policy_sent ADD COLUMN disk_metrics TEXT NOT NULL DEFAULT '[]';",
    }),
    // For the rules about commands (R3, R4, R10): the identities of the commands an administrator has closed the finding with,
    // oldest first (null for a row of an earlier version: its command is then read from its program), and the other commands
    // seen since. `closed_at` is the time of the last closing. `resource_processes` holds every process a resource alert has
    // counted, as long as it runs; `boot` is null when the samples carry no boot id.
    Object.freeze({
        name: 'core-009-finding-identities',
        sql: `
ALTER TABLE findings ADD COLUMN identities TEXT;
ALTER TABLE findings ADD COLUMN commands TEXT;
ALTER TABLE findings ADD COLUMN closed_at INTEGER;
CREATE TABLE resource_processes (
    pid INTEGER NOT NULL,
    start INTEGER NOT NULL,
    finding_id INTEGER NOT NULL,
    boot TEXT,
    PRIMARY KEY (pid, start, finding_id)
) WITHOUT ROWID;`,
    }),
]);

const SEVERITY_RANK = `CASE severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;
const rankOf = (severity) => (severity === 'high' ? 3 : severity === 'medium' ? 2 : 1);
const AI_BUDGET_DAYS = 7;
const MAX_NOTES = 50;
export const MAX_IDENTITIES = 32;
// The other commands listed on a finding. The second limit keeps a full page of findings inside one answer of the socket.
export const MAX_COMMANDS = 10;
const MAX_COMMANDS_LENGTH = 8192;
const MAX_NOTE_LENGTH = 2000;
const POLICY_HISTORY = 256;

// A stored policy revision, or 0 when it is not one this version could have written.
function sanePolicyRevision(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 && number <= POLICY_FLOOR_MAX ? number : 0;
}

function parse(text, fallback = null) {
    if (text === null || text === undefined) return fallback;
    try { return JSON.parse(text); } catch { return fallback; }
}

function json(value) {
    return value === undefined || value === null ? null : JSON.stringify(value);
}

// The identity of a published command line, or null when it cannot be compared with another one: none was published, or Ploinky
// cut it, and the part that differs (the digest of inline code) may be in what was cut. What Ploinky withholds is not part of
// it, and inline code stands there as a digest whose key is new in every Router process.
export function commandIdentity(program) {
    const text = program?.cmd?.text;
    if (typeof text !== 'string' || text === '' || program.cmd.truncated === true || program.signals?.overLimit === true) return null;
    return crypto.createHash('sha256').update(text).digest('hex');
}

const commandText = (program) => (typeof program?.cmd?.text === 'string' ? program.cmd.text : '');

// Adds a command that runs beside the one an open finding shows. One that finds no room is only noted (`more`).
function listCommand(commands, program, id, at) {
    const text = commandText(program);
    const known = commands.list.find((entry) => (id === null ? entry.id === null && entry.text === text : entry.id === id));
    if (known) { known.lastAt = Math.max(known.lastAt, at); return; }
    const length = commands.list.reduce((sum, entry) => sum + entry.text.length, 0);
    if (commands.list.length >= MAX_COMMANDS || length + text.length > MAX_COMMANDS_LENGTH) { commands.more = true; return; }
    commands.list.push({ id, text, firstAt: at, lastAt: at });
}

function agentFrom(row) {
    if (!row) return null;
    return {
        agent: row.agent,
        monitoring: row.monitoring === 1,
        monitoringChangedAt: row.monitoring_changed_at,
        monitoringChangedBy: row.monitoring_changed_by,
        mode: row.mode,
        exceptions: parse(row.exceptions, []),
        r6Enabled: row.r6_enabled === 1,
        scanPrivateHome: row.scan_private_home === 1,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        learningUntil: row.learning_until,
        learningReason: row.learning_reason,
        imageRef: row.image_ref,
        imageId: row.image_id,
        lastReinstallAt: row.last_reinstall_at,
    };
}

function knownFrom(row) {
    return {
        agent: row.agent,
        key: row.key,
        exeKey: row.exe_key,
        name: row.name,
        exePath: row.exe_path,
        exeSha256: row.exe_sha256,
        scriptPath: row.script_path,
        scriptSha256: row.script_sha256,
        exeUnavailable: row.exe_unavailable ?? null,
        scriptUnavailable: row.script_unavailable ?? null,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
    };
}

// The fixed start of the detail of a Router gap that says files are not fingerprinted or scanned for a scope.
export const FILE_COVERAGE_PREFIX = 'file coverage blocked: ';
export const PROOF_WITHHELD = 'file proof withheld';
// Two repeats may be missed before a note counts as a new episode.
const PROOF_WITHHELD_REPEAT_MS = 90_000;
export const FILE_COVERAGE_CLEARED_META = 'file_coverage_cleared_gap_id';

export function findingFrom(row) {
    if (!row) return null;
    return {
        id: String(row.id),
        agent: row.agent,
        rule: row.rule,
        severity: row.severity,
        status: row.status,
        title: row.title,
        count: row.count,
        firstAt: row.first_at,
        lastAt: row.last_at,
        program: parse(row.program),
        owner: parse(row.owner),
        facts: parse(row.facts),
        scan: parse(row.scan),
        ai: parse(row.ai),
        email: parse(row.email),
        notes: parse(row.notes, []),
        stop: parse(row.stop),
        context: parse(row.context),
        // The other commands seen since the finding was last closed; `partial` when Ploinky did not publish all of one.
        commands: (parse(row.commands)?.list ?? []).map(({ id, text, firstAt, lastAt }) => ({ text, partial: id === null, firstAt, lastAt })),
        moreCommands: parse(row.commands)?.more === true,
        // The occurrence a recurring finding stands for, and when it last became news (reopened or raised).
        event: row.event ?? null,
        notifyAt: row.notify_at ?? null,
        dedupeKey: row.dedupe_key,
    };
}

const AGENT_COLUMNS = Object.freeze({
    monitoring: ['monitoring', (value) => (value ? 1 : 0)],
    monitoringChangedAt: ['monitoring_changed_at', (value) => value],
    monitoringChangedBy: ['monitoring_changed_by', (value) => value],
    mode: ['mode', (value) => value],
    exceptions: ['exceptions', (value) => JSON.stringify(value)],
    r6Enabled: ['r6_enabled', (value) => (value ? 1 : 0)],
    scanPrivateHome: ['scan_private_home', (value) => (value ? 1 : 0)],
    firstSeen: ['first_seen', (value) => value],
    lastSeen: ['last_seen', (value) => value],
    learningUntil: ['learning_until', (value) => value],
    learningReason: ['learning_reason', (value) => value],
    imageRef: ['image_ref', (value) => value],
    imageId: ['image_id', (value) => value],
    lastReinstallAt: ['last_reinstall_at', (value) => value],
});

// `finding id` crosses process boundaries as a decimal string.
export function parseFindingId(value) {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !/^[0-9]{1,15}$/.test(text)) throw fail('invalid_finding', 'The finding id is not valid.');
    return Number(text);
}

export function openStore({
    path: databaseFile,
    now = () => Date.now(),
    limits = LIMITS,
    migrations = [],
    chunkRows = 5000,
} = {}) {
    if (!databaseFile) throw new Error('openStore needs a database path.');
    fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
    const db = new DatabaseSync(databaseFile);
    // auto_vacuum only takes effect before the first table exists, so it comes first, then the journal mode.
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA journal_mode = WAL');
    if (db.prepare('PRAGMA auto_vacuum').get().auto_vacuum !== 2) {
        // A file created without it: converting needs one VACUUM, cheap while the file is small.
        db.exec('PRAGMA auto_vacuum = INCREMENTAL');
        db.exec('VACUUM');
    }
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    // About 1 MiB of write-ahead log before a checkpoint, and the log file is cut back to 2 MiB after one.
    db.exec('PRAGMA wal_autocheckpoint = 256');
    db.exec('PRAGMA journal_size_limit = 2097152');

    const statements = new Map();
    const stmt = (sql) => {
        let prepared = statements.get(sql);
        if (!prepared) {
            prepared = db.prepare(sql);
            statements.set(sql, prepared);
        }
        return prepared;
    };
    let depth = 0;
    function transaction(work) {
        if (depth > 0) return work();
        db.exec('BEGIN IMMEDIATE');
        depth = 1;
        try {
            const result = work();
            db.exec('COMMIT');
            depth = 0;
            return result;
        } catch (error) {
            try { db.exec('ROLLBACK'); } catch { /* the connection may be gone */ }
            depth = 0;
            throw error;
        }
    }

    // Migrations: each entry is applied once, in array order, and recorded by name.
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL) WITHOUT ROWID');
    for (const migration of [...CORE_MIGRATIONS, ...migrations]) {
        const sql = typeof migration === 'string' ? migration : migration.sql;
        const label = typeof migration === 'string' ? `sql-${crypto.createHash('sha256').update(migration).digest('hex').slice(0, 16)}` : migration.name;
        if (!label) throw new Error('A migration needs a name.');
        if (stmt('SELECT 1 AS found FROM schema_migrations WHERE name = ?').get(label)) continue;
        transaction(() => {
            if (typeof migration.up === 'function') migration.up(db);
            else db.exec(sql);
            stmt('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(label, now());
        });
    }

    // ----- meta, settings, cursor -----

    const getMeta = (key, fallback = null) => {
        const row = stmt('SELECT value FROM meta WHERE key = ?').get(key);
        return row ? parse(row.value, fallback) : fallback;
    };
    const setMeta = (key, value) => {
        stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
    };

    // ----- storage -----

    function pragma(name) {
        const row = db.prepare(`PRAGMA ${name}`).get();
        return Number(Object.values(row)[0]);
    }
    // Live pages plus the write-ahead log: a plain file size would still count freed pages.
    function storageUsage() {
        const pageSize = pragma('page_size');
        const livePages = pragma('page_count') - pragma('freelist_count');
        let walBytes = 0;
        try { walBytes = fs.statSync(`${databaseFile}-wal`).size; } catch { walBytes = 0; }
        return { pageSize, livePages, walBytes, liveBytes: livePages * pageSize + walBytes, limitBytes: limits.databaseBytes, reserveBytes: limits.reserveBytes };
    }
    function reclaim() {
        db.exec('PRAGMA incremental_vacuum');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    function deleteOldestEvents(rows) {
        return Number(stmt('DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT ?)').run(rows).changes);
    }
    // The hourly counters are the next to go, oldest hour first: they grow with the number of distinct programs.
    function deleteOldestCounters(rows) {
        return Number(stmt('DELETE FROM counters WHERE (agent, key, hour) IN (SELECT agent, key, hour FROM counters ORDER BY hour LIMIT ?)').run(rows).changes);
    }
    // The state survives a restart, so that a restart that finds the storage still full is not a new crossing.
    const persistedStorage = getMeta('storage_state');
    const storage = { state: persistedStorage?.state === 'nearly-full' ? 'nearly-full' : 'ok', since: persistedStorage?.since ?? null, trimmed: 0 };
    // Called after writes. Over the soft limit (limit minus the reserve) the oldest start and exit records go first, then
    // the oldest hourly counters, and the freed pages are returned. If nothing but findings and audit entries is left,
    // storing records stops.
    function enforceLimit() {
        const soft = limits.databaseBytes - limits.reserveBytes;
        let usage = storageUsage();
        let transition = null;
        if (usage.liveBytes >= soft) {
            const target = soft * 0.9;
            for (;;) {
                let deleted = deleteOldestEvents(chunkRows);
                if (deleted === 0) deleted = deleteOldestCounters(chunkRows);
                storage.trimmed += deleted;
                reclaim();
                usage = storageUsage();
                if (usage.liveBytes < target || deleted === 0) break;
            }
        }
        if (usage.liveBytes >= soft) {
            if (storage.state !== 'nearly-full') {
                storage.state = 'nearly-full';
                storage.since = now();
                transition = 'nearly-full';
            }
        } else if (storage.state !== 'ok' && usage.liveBytes < soft * 0.9) {
            storage.state = 'ok';
            storage.since = null;
            transition = 'ok';
        }
        if (transition) setMeta('storage_state', { state: storage.state, since: storage.since });
        return { ...usage, state: storage.state, transition };
    }

    // Remembers a process of a resource alert. False when the finding has counted it: the boot id decides only when both are known.
    function countProcess(findingId, { pid, start, boot }) {
        const row = stmt('SELECT boot FROM resource_processes WHERE pid = ? AND start = ? AND finding_id = ?').get(pid, start, findingId);
        if (row && (row.boot === null || boot === null || row.boot === boot)) return false;
        stmt('INSERT OR REPLACE INTO resource_processes (pid, start, finding_id, boot) VALUES (?, ?, ?, ?)').run(pid, start, findingId, boot);
        return true;
    }

    // Every finding the monitor opens again by itself leaves an audit row with the status it had.
    function auditReopen(before, reason, severity, at) {
        store.addAudit({
            at, actorId: 'internal:monitor', actorName: 'monitor', action: 'finding.auto_reopen', subject: String(before.id),
            detail: { agent: before.agent, rule: before.rule, reason, from: before.status, previousSeverity: before.severity, severity },
        });
    }

    const store = {
        path: databaseFile,
        db,
        transaction,
        getMeta,
        setMeta,
        storageUsage,
        enforceLimit,
        get storageState() { return storage.state; },
        get storageInfo() { return { ...storage }; },
        eventsAllowed: () => storage.state === 'ok',
        pragma,

        // Missing fields (a later version adds one) take their defaults.
        readSettings() {
            const stored = getMeta('settings') || {};
            return normalizeSettings({}, {
                ...DEFAULT_SETTINGS,
                ...stored,
                retention: { ...DEFAULT_SETTINGS.retention, ...(stored.retention || {}) },
                ai: { ...DEFAULT_SETTINGS.ai, ...(stored.ai || {}) },
                knownBad: stored.knownBad || DEFAULT_SETTINGS.knownBad,
            });
        },
        writeSettings(settings) { setMeta('settings', settings); },

        getCursor: () => getMeta('cursor'),
        setCursor(cursor) { setMeta('cursor', cursor); },

        // ----- agents -----
        getAgent: (agent) => agentFrom(stmt('SELECT * FROM agents WHERE agent = ?').get(agent)),
        listAgents: () => stmt('SELECT * FROM agents ORDER BY agent').all().map(agentFrom),
        ensureAgent(agent, _at) {
            const existing = stmt('SELECT * FROM agents WHERE agent = ?').get(agent);
            if (existing) return agentFrom(existing);
            const defaults = agentDefaults(agent);
            // `first_seen` stays empty until a program of the agent is seen: that moment opens the learning window.
            stmt('INSERT INTO agents (agent, mode, exceptions, r6_enabled) VALUES (?, ?, ?, ?)')
                .run(agent, defaults.mode, JSON.stringify(defaults.exceptions), defaults.r6Enabled ? 1 : 0);
            return agentFrom(stmt('SELECT * FROM agents WHERE agent = ?').get(agent));
        },
        updateAgent(agent, patch) {
            const sets = [];
            const values = [];
            for (const [key, value] of Object.entries(patch)) {
                const column = AGENT_COLUMNS[key];
                if (!column) throw new Error(`Unknown agent field: ${key}`);
                sets.push(`${column[0]} = ?`);
                values.push(column[1](value));
            }
            if (!sets.length) return store.getAgent(agent);
            db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE agent = ?`).run(...values, agent);
            return store.getAgent(agent);
        },
        offAgents: () => stmt('SELECT agent FROM agents WHERE monitoring = 0 ORDER BY agent').all().map((row) => row.agent),
        privateHomeAgents: () => stmt('SELECT agent FROM agents WHERE scan_private_home = 1 ORDER BY agent').all().map((row) => row.agent),

        // ----- known programs -----
        loadKnown: () => stmt('SELECT * FROM known_programs').all().map(knownFrom),
        countKnown: (agent) => Number(stmt('SELECT COUNT(*) AS n FROM known_programs WHERE agent = ?').get(agent).n),
        insertKnown(entry) {
            stmt(`INSERT INTO known_programs (agent, key, exe_key, name, exe_path, exe_sha256, script_path, script_sha256, exe_unavailable, script_unavailable, first_seen, last_seen)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(agent, key) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`)
                .run(entry.agent, entry.key, entry.exeKey, entry.name ?? null, entry.exePath ?? null, entry.exeSha256 ?? null,
                    entry.scriptPath ?? null, entry.scriptSha256 ?? null, entry.exeUnavailable ?? null, entry.scriptUnavailable ?? null, entry.at, entry.at);
        },
        touchKnown(agent, key, at) {
            stmt('UPDATE known_programs SET last_seen = MAX(last_seen, ?) WHERE agent = ? AND key = ?').run(at, agent, key);
        },
        // A known program learned without a fingerprint gets its first one: the row keeps its first sighting and takes the key
        // and the fingerprints of the program (an existing row with that key wins, and the old row goes).
        upgradeKnown(agent, oldKey, entry) {
            const old = stmt('SELECT first_seen FROM known_programs WHERE agent = ? AND key = ?').get(agent, oldKey);
            stmt('DELETE FROM known_programs WHERE agent = ? AND key = ?').run(agent, oldKey);
            store.insertKnown({ ...entry, agent, at: entry.at });
            if (old) stmt('UPDATE known_programs SET first_seen = MIN(first_seen, ?) WHERE agent = ? AND key = ?').run(old.first_seen, agent, entry.key);
        },
        removeKnown: (agent, key) => Number(stmt('DELETE FROM known_programs WHERE agent = ? AND key = ?').run(agent, key).changes),
        listKnown(agent, { limit = 200, offset = 0 } = {}) {
            return stmt('SELECT * FROM known_programs WHERE agent = ? ORDER BY first_seen, key LIMIT ? OFFSET ?').all(agent, limit, offset).map(knownFrom);
        },
        getKnown: (agent, key) => {
            const row = stmt('SELECT * FROM known_programs WHERE agent = ? AND key = ?').get(agent, key);
            return row ? knownFrom(row) : null;
        },

        // ----- counters and events -----
        addCounter(agent, key, hour, starts, exits) {
            stmt(`INSERT INTO counters (agent, key, hour, starts, exits) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(agent, key, hour) DO UPDATE SET starts = starts + excluded.starts, exits = exits + excluded.exits`)
                .run(agent, key, hour, starts, exits);
        },
        listCounters({ agent, from, to } = {}) {
            return stmt('SELECT agent, key, hour, starts, exits FROM counters WHERE agent = ? AND hour >= ? AND hour <= ? ORDER BY hour, key')
                .all(agent, Math.floor(from / MS_HOUR), Math.floor(to / MS_HOUR));
        },
        // Every counter key in use, per agent: the processor caps the number of distinct keys of an agent.
        counterKeys: () => stmt('SELECT DISTINCT agent, key FROM counters').all(),
        counterTotals: () => stmt('SELECT COALESCE(SUM(starts), 0) AS starts, COALESCE(SUM(exits), 0) AS exits FROM counters').get(),
        addEvent(event) {
            stmt('INSERT INTO events (at, agent, kind, key, name, pid, start, gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(event.at, event.agent, event.kind, event.key ?? null, event.name ?? null, event.pid ?? null, event.start ?? null, event.gen ?? null);
        },
        countEvents: () => Number(stmt('SELECT COUNT(*) AS n FROM events').get().n),
        listEvents: ({ agent, limit = 200 } = {}) => stmt('SELECT * FROM events WHERE (? IS NULL OR agent = ?) ORDER BY id DESC LIMIT ?').all(agent ?? null, agent ?? null, limit),

        // ----- gaps -----
        // The Router says "file proof withheld" again every 30 seconds while it lasts. A repeat extends the entry of its agent, so
        // that a long episode neither fills the table nor pushes other gaps off the status page.
        addGap(gap) {
            if (gap.reason === 'degraded' && gap.detail === PROOF_WITHHELD && Number.isFinite(gap.from)) {
                const extended = stmt(`UPDATE gaps SET to_at = MAX(to_at, ?), recorded_at = ? WHERE id = (SELECT id FROM gaps
                    WHERE to_at >= ? AND from_at <= ? AND scope = ? AND reason = 'degraded' AND detail = ? ORDER BY id DESC LIMIT 1)`)
                    .run(gap.to, gap.recordedAt, gap.from - PROOF_WITHHELD_REPEAT_MS, gap.to, gap.scope, PROOF_WITHHELD);
                if (extended.changes) return;
            }
            stmt('INSERT INTO gaps (epoch, seq, from_at, to_at, reason, scope, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(gap.epoch ?? null, gap.seq ?? null, gap.from ?? null, gap.to, gap.reason, gap.scope, gap.detail ?? null, gap.recordedAt);
        },
        listGaps({ since = 0, limit = 200 } = {}) {
            return stmt('SELECT * FROM gaps WHERE to_at >= ? ORDER BY id DESC LIMIT ?').all(since, limit).map((row) => ({
                id: row.id, epoch: row.epoch, seq: row.seq, from: row.from_at, to: row.to_at, reason: row.reason, scope: row.scope, detail: row.detail, recordedAt: row.recorded_at,
            }));
        },
        countGaps: () => Number(stmt('SELECT COUNT(*) AS n FROM gaps').get().n),
        maxGapId: () => Number(stmt('SELECT COALESCE(MAX(id), 0) AS n FROM gaps').get().n),
        // The scopes whose file coverage is blocked: the newest `file coverage blocked: ` gap of a scope is newer than the
        // newest full snapshot (whose last gap id is kept in the meta table). `since` is the oldest uncleared gap of the
        // same detail in that scope.
        fileCoverageBlockers() {
            const cleared = Number(getMeta(FILE_COVERAGE_CLEARED_META, 0)) || 0;
            const rows = stmt("SELECT scope, detail, to_at FROM gaps WHERE id > ? AND reason = 'degraded' AND substr(detail, 1, ?) = ? ORDER BY id")
                .all(cleared, FILE_COVERAGE_PREFIX.length, FILE_COVERAGE_PREFIX);
            const byScope = new Map();
            for (const row of rows) {
                const known = byScope.get(row.scope);
                byScope.set(row.scope, { scope: row.scope, detail: row.detail.slice(FILE_COVERAGE_PREFIX.length), since: known && known.detail === row.detail.slice(FILE_COVERAGE_PREFIX.length) ? known.since : row.to_at });
            }
            return [...byScope.values()];
        },

        // ----- findings -----
        // A repeat of the same rule for the same subject updates the count and the last time (and raises, never lowers, the
        // severity). A finding that an administrator closed or acknowledged is open again, audited, when
        //   - its severity rises;
        //   - `byCommand` is set (R3, R4, R10) and the command is not one the finding was closed with, or cannot be compared;
        //   - `process` is set (resource alerts), it started after the closing, and the finding is not a false positive;
        //   - `reopen` is set and `event` differs from the stored one: a new occurrence, whose facts are shown.
        // It then shows the program that opened it. An open finding keeps the one it shows and lists the other commands beside it.
        // With `once`, a repeat of the same event does not count (a foreign switch list is said again by every reconnection's
        // hello). A `process` ({ pid, start, boot, startedAt }) counts once as long as it runs, and the newest is shown.
        upsertFinding({ agent, rule, key, severity, title, program = null, owner = null, facts = null, context = null, event = null, reopen = false, once = false, byCommand = false, process = null, at }) {
            // `context` may be a function: it is called only for a finding that is new or shows another command.
            const contextOf = () => json(typeof context === 'function' ? context() : context);
            return transaction(() => {
                const before = stmt('SELECT * FROM findings WHERE agent = ? AND rule = ? AND dedupe_key = ?').get(agent, rule, key);
                if (!before) {
                    const row = stmt(`INSERT INTO findings (agent, rule, dedupe_key, severity, status, title, count, first_at, last_at, program, owner, facts, context, event, notes)
                        VALUES (?, ?, ?, ?, 'open', ?, 1, ?, ?, ?, ?, ?, ?, ?, '[]') RETURNING id`)
                        .get(agent, rule, key, severity, title, at, at, json(program), json(owner), json(facts), contextOf(), event ?? null);
                    if (process) countProcess(row.id, process);
                    return { id: String(row.id), created: true, severity, status: 'open', count: 1, raised: false, reopened: false };
                }
                const closed = before.status !== 'open';
                const reopening = reopen === true && event !== null && event !== undefined;
                const newEvent = reopening && before.event !== event;
                const raised = rankOf(severity) > rankOf(before.severity);
                const shown = byCommand ? parse(before.program) : null;
                const command = byCommand ? commandIdentity(program) : null;
                const newCommand = byCommand && closed && (command === null || !(parse(before.identities) ?? [commandIdentity(shown)]).includes(command));
                const newProcess = process !== null && countProcess(before.id, process);
                const laterProcess = newProcess && before.status !== 'false_positive' && process.startedAt > (before.closed_at ?? before.last_at);
                const reopened = closed && (raised || newCommand || laterProcess || newEvent);
                const showsProgram = program !== null && (newProcess || (reopened && !newEvent));
                const otherCommand = byCommand && (command === null ? commandText(program) !== commandText(shown) : command !== commandIdentity(shown));
                const replacesCommand = showsProgram && otherCommand;
                let commands = before.commands;
                if (byCommand && reopened) commands = null;
                else if (otherCommand && !closed) {
                    const listed = parse(before.commands) ?? { list: [], more: false };
                    listCommand(listed, program, command, at);
                    commands = json(listed);
                }
                const counts = process !== null ? newProcess : !(once && reopening && !newEvent);
                const after = {
                    severity: raised ? severity : before.severity, status: reopened ? 'open' : before.status, count: before.count + (counts ? 1 : 0),
                };
                stmt(`UPDATE findings SET severity = ?, status = ?, count = ?, last_at = MAX(last_at, ?), event = ?, notify_at = ?,
                    program = ?, owner = ?, facts = ?, context = ?, ai = ?, commands = ? WHERE id = ?`)
                    .run(after.severity, after.status, after.count, at, newEvent ? event : before.event,
                        newEvent || raised || reopened ? at : before.notify_at,
                        showsProgram ? json(program) : before.program, showsProgram ? json(owner) : before.owner,
                        showsProgram || newEvent ? json(facts) : before.facts,
                        // The opinion was about the command that is no longer shown.
                        replacesCommand ? contextOf() : before.context, replacesCommand ? null : before.ai, commands, before.id);
                if (reopened) {
                    auditReopen(before, raised ? 'severity-raised' : newCommand ? (command === null ? 'command-not-comparable' : 'new-command')
                        : laterProcess ? 'new-process' : 'new-event', after.severity, at);
                }
                return { id: String(before.id), created: false, ...after, raised, reopened };
            });
        },
        // A process that has exited will not be seen over a limit again.
        forgetProcess(pid, start) {
            stmt('DELETE FROM resource_processes WHERE pid = ? AND start = ?').run(pid, start);
        },
        // After a complete snapshot: the counted processes for which `gone(agent, pid, start)` answers true.
        forgetProcesses(gone) {
            for (const row of stmt('SELECT p.pid, p.start, f.agent FROM resource_processes p JOIN findings f ON f.id = p.finding_id').all()) {
                if (gone(row.agent, row.pid, row.start)) store.forgetProcess(row.pid, row.start);
            }
        },
        // Whether an earlier version stored a finding for this one process (`process:<boot or epoch>:<pid>:<start>`). An epoch,
        // which stood in for a missing boot id, is shorter than one and names nothing after a Router restart.
        hasProcessFinding(agent, rule, { pid, start, boot }) {
            return stmt("SELECT dedupe_key FROM findings WHERE agent = ? AND rule = ? AND dedupe_key LIKE 'process:%'").all(agent, rule).some((row) => {
                const [, stored, ...id] = row.dedupe_key.split(':');
                return id.join(':') === `${pid}:${start}` && (boot === null || stored === boot || stored.length < 64);
            });
        },
        // A recurring finding whose subject is no longer present (a foreign holder missing from a hello): its event becomes
        // `absent:<at>`, so that the subject's return is a new event and reopens it. Neither the count nor the times move.
        markSubjectsAbsent({ rule, present, at }) {
            return Number(stmt(`UPDATE findings SET event = ? WHERE rule = ? AND (event IS NULL OR event NOT LIKE 'absent:%')
                AND agent NOT IN (SELECT value FROM json_each(?))`).run(`absent:${at}`, rule, JSON.stringify(present)).changes);
        },
        getFinding: (id) => findingFrom(stmt('SELECT * FROM findings WHERE id = ?').get(parseFindingId(id))),
        listFindings({ status, severity, agent, rule, limit = 200, before } = {}) {
            const clauses = [];
            const values = [];
            if (status) { clauses.push('status = ?'); values.push(status); }
            if (severity) { clauses.push('severity = ?'); values.push(severity); }
            if (agent) { clauses.push('agent = ?'); values.push(agent); }
            if (rule) { clauses.push('rule = ?'); values.push(rule); }
            if (before) {
                const cursor = stmt(`SELECT ${SEVERITY_RANK} AS rank, last_at, id FROM findings WHERE id = ?`).get(parseFindingId(before));
                if (!cursor) return [];
                clauses.push(`(${SEVERITY_RANK} < ? OR (${SEVERITY_RANK} = ? AND (last_at < ? OR (last_at = ? AND id < ?))))`);
                values.push(cursor.rank, cursor.rank, cursor.last_at, cursor.last_at, cursor.id);
            }
            const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
            return db.prepare(`SELECT * FROM findings ${where} ORDER BY ${SEVERITY_RANK} DESC, last_at DESC, id DESC LIMIT ?`).all(...values, limit).map(findingFrom);
        },
        findingsSince: (afterId, limit = 500) => stmt('SELECT * FROM findings WHERE id > ? ORDER BY id LIMIT ?').all(afterId, limit).map(findingFrom),
        // Open findings by severity, for the alert indicator: always the three keys.
        countOpenFindingsBySeverity() {
            const counts = { high: 0, medium: 0, low: 0 };
            for (const row of stmt(`SELECT severity, COUNT(*) AS n FROM findings WHERE status = 'open' GROUP BY severity`).all()) {
                if (Object.hasOwn(counts, row.severity)) counts[row.severity] = Number(row.n);
            }
            return counts;
        },
        countFindings: (status) => Number(stmt('SELECT COUNT(*) AS n FROM findings WHERE (? IS NULL OR status = ?)').get(status ?? null, status ?? null).n),
        // Closing a finding of a command rule covers the command it shows and the ones it lists, and no other: the list says when
        // there were more.
        setFindingStatus(id, status, at = now()) {
            transaction(() => {
                const row = stmt('SELECT * FROM findings WHERE id = ?').get(parseFindingId(id));
                if (!row) return;
                stmt('UPDATE findings SET status = ? WHERE id = ?').run(status, row.id);
                if (status === 'open') return;
                let identities = parse(row.identities);
                if (COMMAND_RULES.includes(row.rule)) {
                    const seen = [commandIdentity(parse(row.program)), ...(parse(row.commands)?.list ?? []).map((entry) => entry.id)].filter(Boolean);
                    identities = [...(identities ?? []).filter((entry) => !seen.includes(entry)), ...seen].slice(-MAX_IDENTITIES);
                }
                stmt('UPDATE findings SET identities = ?, closed_at = ? WHERE id = ?').run(json(identities), at, row.id);
            });
        },
        addFindingNote(id, note) {
            const row = stmt('SELECT notes FROM findings WHERE id = ?').get(parseFindingId(id));
            const notes = parse(row?.notes, []);
            if (notes.length >= MAX_NOTES) throw fail('too_many_notes', 'This finding has the most notes it can hold.');
            notes.push({ at: note.at, by: note.by, text: String(note.text).slice(0, MAX_NOTE_LENGTH) });
            stmt('UPDATE findings SET notes = ? WHERE id = ?').run(JSON.stringify(notes), parseFindingId(id));
        },
        setFindingStop(id, stop) {
            stmt('UPDATE findings SET stop = ? WHERE id = ?').run(json(stop), parseFindingId(id));
        },
        setFindingField(id, field, value) {
            if (!['scan', 'ai', 'email'].includes(field)) throw new Error(`Unknown finding field: ${field}`);
            db.prepare(`UPDATE findings SET ${field} = ? WHERE id = ?`).run(json(value), parseFindingId(id));
        },
        setFindingSeverity(id, severity) {
            stmt('UPDATE findings SET severity = ? WHERE id = ?').run(severity, parseFindingId(id));
        },
        // Raise only: what a slow writer (the AI opinion) read earlier never lowers what a rule raised in between. A
        // finding that no longer exists changes nothing. A raise makes the finding news again (`notify_at`) and opens a closed
        // one, as a raise by a rule does. Returns whether the row exists.
        raiseFindingSeverity(id, severity, at = now()) {
            return transaction(() => {
                const before = stmt('SELECT * FROM findings WHERE id = ?').get(parseFindingId(id));
                if (!before) return false;
                if (rankOf(severity) <= rankOf(before.severity)) return true;
                stmt("UPDATE findings SET severity = ?, status = 'open', notify_at = ? WHERE id = ?").run(severity, at, before.id);
                if (before.status !== 'open') auditReopen(before, 'severity-raised', severity, at);
                return true;
            });
        },
        // What the notifier reads: findings by their first sighting (oldest first, so a cursor can follow), open High
        // findings of any age, the intervals without coverage, the agents that are switched off.
        // A finding is news from its first sighting, or from the time it was reopened or raised, whichever is later.
        findingsFirstSeenSince: (since, limit = 2000) => stmt('SELECT * FROM findings WHERE COALESCE(notify_at, first_at) >= ? ORDER BY COALESCE(notify_at, first_at), id LIMIT ?').all(since, limit).map(findingFrom),
        openHighFindings: (limit = 2000) => stmt(`SELECT * FROM findings WHERE status = 'open' AND severity = 'high' ORDER BY id LIMIT ?`).all(limit).map(findingFrom),
        activeHighFindings(agent = null) {
            const sql = agent === null
                ? "SELECT agent, dedupe_key, program FROM findings WHERE status IN ('open', 'acknowledged', 'dismissed') AND severity = 'high'"
                : "SELECT agent, dedupe_key, program FROM findings WHERE status IN ('open', 'acknowledged', 'dismissed') AND severity = 'high' AND agent = ?";
            const rows = agent === null ? stmt(sql).all() : stmt(sql).all(agent);
            return rows.map((row) => ({ agent: row.agent, dedupeKey: row.dedupe_key, program: parse(row.program) }));
        },
        reopenFalsePositiveFindings(agent, key, rules, at = now()) {
            if (!Array.isArray(rules) || !rules.length) return [];
            const placeholders = rules.map(() => '?').join(', ');
            const ids = db.prepare(`SELECT id FROM findings WHERE agent = ? AND dedupe_key = ? AND status = 'false_positive' AND rule IN (${placeholders}) ORDER BY id`)
                .all(agent, key, ...rules).map((row) => String(row.id));
            if (!ids.length) return [];
            db.prepare(`UPDATE findings SET status = 'open', notify_at = ? WHERE agent = ? AND dedupe_key = ? AND status = 'false_positive' AND rule IN (${placeholders})`)
                .run(at, agent, key, ...rules);
            return ids;
        },
        gapsBetween(from, to, limit = 1000) {
            return stmt('SELECT * FROM gaps WHERE to_at >= ? AND COALESCE(from_at, to_at) <= ? ORDER BY to_at, id LIMIT ?').all(from, to, limit).map((row) => ({
                id: row.id, from: row.from_at ?? row.to_at, to: row.to_at, reason: row.reason, scope: row.scope,
            }));
        },
        // One more call to the model today, unless the day's budget is spent. A budget of zero admits nothing, also on a
        // day that has no row yet.
        tryReserveAiCall(day, limit) {
            if (!(Number(limit) > 0)) return false;
            const result = stmt('INSERT INTO ai_budget (day, calls) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET calls = calls + 1 WHERE calls < ?').run(day, limit);
            return Number(result.changes) === 1;
        },
        // The call was refused before it reached a model.
        releaseAiCall(day) {
            stmt('UPDATE ai_budget SET calls = calls - 1 WHERE day = ? AND calls > 0').run(day);
        },
        aiCallsOn: (day) => Number(stmt('SELECT COALESCE(SUM(calls), 0) AS n FROM ai_budget WHERE day = ?').get(day).n),
        // Findings whose stop request ended in "disabled" (an answer, or observed) and that were not seen running again yet.
        disabledStops() {
            return stmt(`SELECT * FROM findings WHERE stop IS NOT NULL`).all().map(findingFrom)
                .filter((finding) => finding.stop?.outcome === 'disabled' && !finding.stop.resumedAt);
        },
        // Stop requests whose outcome is not known (no outcome recorded, or no answer from Ploinky): the stream can settle them,
        // until they expire.
        unsettledStops() {
            return stmt(`SELECT * FROM findings WHERE stop IS NOT NULL`).all().map(findingFrom)
                .filter((finding) => (finding.stop?.outcome === null || finding.stop?.outcome === undefined || finding.stop?.outcome === 'no_answer')
                    && !finding.stop.resumedAt && !finding.stop.expiredAt && Number.isFinite(Number(finding.stop.requestedAt)));
        },

        // ----- audit -----
        addAudit({ at, actorId, actorName, action, subject = null, detail = null }) {
            stmt('INSERT INTO audit (at, actor_id, actor_name, action, subject, detail) VALUES (?, ?, ?, ?, ?, ?)')
                .run(at, actorId ?? null, actorName ?? null, action, subject, json(detail));
        },
        stopRequestAudit(subject, requestId, actorId) {
            return !!stmt(`SELECT 1 FROM audit WHERE action = 'finding.stop_requested' AND subject = ? AND actor_id = ? AND json_extract(detail, '$.requestId') = ? LIMIT 1`)
                .get(String(subject), actorId, requestId);
        },
        listAudit({ since = 0, action, limit = 200, before } = {}) {
            const clauses = ['at >= ?'];
            const values = [since];
            if (action) { clauses.push('action = ?'); values.push(action); }
            if (before) { clauses.push('id < ?'); values.push(Number(before)); }
            return db.prepare(`SELECT * FROM audit WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...values, limit).map((row) => ({
                id: String(row.id), at: row.at, actor: { id: row.actor_id, name: row.actor_name }, action: row.action, subject: row.subject, detail: parse(row.detail),
            }));
        },

        // ----- policy revisions sent to the Router -----
        // The next revision is one above the floor. The floor is its own stored value (`policy_floor_v2`); a store written by
        // an earlier version derives it once from the old value and the revisions sent, ignoring anything above
        // POLICY_FLOOR_MAX (an earlier version adopted Number.MAX_SAFE_INTEGER, which left no revision to send).
        policyFloor() {
            const stored = getMeta('policy_floor_v2', null);
            if (stored !== null) return sanePolicyRevision(stored);
            return Math.max(sanePolicyRevision(getMeta('policy_floor', 0)),
                sanePolicyRevision(stmt('SELECT COALESCE(MAX(revision), 0) AS r FROM policy_sent WHERE revision <= ?').get(POLICY_FLOOR_MAX).r));
        },
        raisePolicyFloor(revision) {
            const next = sanePolicyRevision(revision);
            if (next > store.policyFloor()) setMeta('policy_floor_v2', next);
        },
        // The Router restarted and holds no list: any revision is accepted again, so the floor starts over. The revisions sent
        // before are kept, so that a list of ours that is still in force is recognised as ours.
        resetPolicyFloor() {
            setMeta('policy_floor_v2', 0);
        },
        // The revision is stored before the request leaves, so a lost answer never causes a reused revision. The most recent
        // POLICY_HISTORY revisions are kept, by the time they were sent (after a reset a new revision can be smaller).
        recordPolicySent({ revision, off, scanPrivateHome, diskMetrics = [], at }) {
            transaction(() => {
                stmt('INSERT OR REPLACE INTO policy_sent (revision, off, scan_private_home, disk_metrics, at) VALUES (?, ?, ?, ?, ?)')
                    .run(revision, JSON.stringify(off), JSON.stringify(scanPrivateHome), JSON.stringify(diskMetrics), at);
                stmt('DELETE FROM policy_sent WHERE revision NOT IN (SELECT revision FROM policy_sent ORDER BY at DESC, rowid DESC LIMIT ?)').run(POLICY_HISTORY);
                store.raisePolicyFloor(revision);
            });
        },
        policySent(revision) {
            const row = stmt('SELECT * FROM policy_sent WHERE revision = ?').get(revision);
            return row ? { revision: row.revision, off: parse(row.off, []), scanPrivateHome: parse(row.scan_private_home, []), diskMetrics: parse(row.disk_metrics, []), at: row.at } : null;
        },

        // ----- retention -----
        retain(retention, at = now()) {
            const removed = {};
            transaction(() => {
                removed.events = Number(stmt('DELETE FROM events WHERE at < ?').run(at - retention.recordsDays * MS_DAY).changes);
                removed.counters = Number(stmt('DELETE FROM counters WHERE hour < ?').run(Math.floor((at - retention.countersDays * MS_DAY) / MS_HOUR)).changes);
                removed.gaps = Number(stmt('DELETE FROM gaps WHERE to_at < ?').run(at - retention.gapsDays * MS_DAY).changes);
                // An open finding stays until somebody looks at it, whatever its age.
                removed.findings = Number(stmt(`DELETE FROM findings WHERE status != 'open' AND last_at < ?`).run(at - retention.findingsDays * MS_DAY).changes);
                removed.audit = Number(stmt('DELETE FROM audit WHERE at < ?').run(at - retention.auditDays * MS_DAY).changes);
                stmt('DELETE FROM resource_processes WHERE finding_id NOT IN (SELECT id FROM findings)').run();
                // Only the last few days of the model budget matter; the count is not part of the report.
                stmt('DELETE FROM ai_budget WHERE day < ?').run(new Date(at - AI_BUDGET_DAYS * MS_DAY).toISOString().slice(0, 10));
            });
            reclaim();
            return removed;
        },
        reclaim,

        close() {
            try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* closing anyway */ }
            statements.clear();
            db.close();
        },
    };
    return store;
}
