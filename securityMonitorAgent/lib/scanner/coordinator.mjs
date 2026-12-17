// The core side of scanning (plan 4.3 processing step 4). It runs inside the core process, which is the only one that opens
// the database: it keeps the queue of files to fetch, hands one job at a time to the scanner worker (a separate process that
// talks to core over the IPC socket, lib/ops/scanner.mjs), and turns what the worker reports into scan results, R8 findings,
// the three scan entries and evidence copies.
//
//   processor  --request()-->  queue  --scanner_next-->  worker (fetch, verify, scan)  --scanner_report-->  report()
//
// request() is synchronous and does no file or network work, because the processor calls it inside the transaction of a batch
// of stream records. It captures what it needs from the program at that moment (the program is gone from the processor when
// it exits, A8), including the baseline state that decides "finding or record" for the scan entries.
//
// Results are cached by (fingerprint, rule-set version). A cached result still raises R8 for every new program that has the
// same file, and is used only for a version that the scanner has confirmed with a heartbeat. Failures of a fetch are facts
// about one program (its identity, not its bytes): they are not cached, and one program's failure never stands in for
// another program's request.
//
// Nothing is dropped silently. A file that cannot be queued (queue limit), a job that stays busy past its limit and a program
// past the requester limit of a job each leave a "scan unavailable" record with the reason (never a finding: the monitor's own
// overload is not a statement about the program) and count in `coverage` of the health view, which the status banner reads.
import * as realBaseline from '../baseline.mjs';
import { createEvidenceStore, evidenceDirectory, scratchDirectory, SHA256_PATTERN, EVIDENCE_LIMIT_BYTES } from '../evidence.mjs';
import { HEALTH_RULES, findingOwner, findingProgram } from '../processor.mjs';
import * as realRules from '../rules.mjs';
import { MS_DAY, MS_MINUTE, dataRoot, selfAgent } from '../settings.mjs';
import { SIZE_LIMITS } from '../routerFiles.mjs';

export const SCAN_ENTRY = Object.freeze({
    privateLocation: 'scan-private-location',
    refused: 'scan-refused',
    unavailable: 'scan-unavailable',
});
export const SCAN_ENTRY_KINDS = Object.freeze(Object.values(SCAN_ENTRY));

const ENTRY_TITLES = Object.freeze({
    [SCAN_ENTRY.privateLocation]: 'Script in a private data location: fingerprinted, not scanned',
    [SCAN_ENTRY.refused]: 'Script could not be scanned',
    [SCAN_ENTRY.unavailable]: 'Scan unavailable',
});

export const DEFAULTS = Object.freeze({
    queueLimit: 2000,
    requestersPerJob: 64,
    idsPerJob: 3,
    leaseMs: 15 * MS_MINUTE,
    heartbeatStaleMs: 30_000,
    maintainEveryMs: MS_MINUTE,
    failureWindowMs: 5 * MS_MINUTE,
    retryAttempts: 3,
    retryBaseMs: 5000,
    busyMaxMs: 10 * MS_MINUTE,
    coverageWindowMs: MS_DAY,
    gapRowsPerAgent: 5000,
    gapQueueLimit: 5000,
    cleanCacheDays: 30,
    findingsDays: 403,
    entriesDays: 30,
    maxMatchesStored: 200,
    matchesShown: 20,
});

const CLEAN_CACHE_MAX = 50_000;
// The reasons of the gap records (`scan-unavailable` entries whose detail is one of them). The first two are the monitor's own
// limits, and the programs behind them are asked for again when there is room; a `fetch-error` is not.
const GAP_REASONS = Object.freeze(['queue-full', 'busy-timeout', 'fetch-error']);
const RETRY_REASONS = new Set(['queue-full', 'busy-timeout']);

function text(value, limit = 300) {
    return typeof value === 'string' ? value.slice(0, limit) : null;
}

function cleanMatches(list, limit) {
    const out = [];
    for (const match of Array.isArray(list) ? list : []) {
        if (!match || typeof match !== 'object' || typeof match.rule !== 'string' || match.rule === '') continue;
        out.push({
            namespace: text(match.namespace, 100) || 'default',
            rule: match.rule.slice(0, 200),
            tags: (Array.isArray(match.tags) ? match.tags : []).filter((tag) => typeof tag === 'string').slice(0, 10).map((tag) => tag.slice(0, 64)),
            author: text(match.author),
            license: text(match.license, 100),
            ruleLicense: text(match.ruleLicense, 200),
            licenseFile: text(match.licenseFile, 200),
            set: text(match.set, 200),
        });
        if (out.length >= limit) break;
    }
    return out;
}

export function createScanCoordinator({
    store,
    now = () => Date.now(),
    env = process.env,
    rules = realRules,
    baseline = realBaseline,
    self = selfAgent(env),
    root = dataRoot(env),
    evidenceLimitBytes = EVIDENCE_LIMIT_BYTES,
    evidenceFs = undefined,
    getRetentionDays = () => 90,
    // The processor's `onFindings`: called, outside the processor's transaction, with `[{ id, agent, rule, created, raised }]` for
    // the findings that report() and next() raise. What request() raises comes back in its result as `events`, for the processor to
    // announce after its own commit.
    onFindings = () => {},
    // `(agent) => { exact, byExe, byName }`: the processor's view of the agent's normal list (`processor.known.api`). Queued scans
    // that are reloaded after a restart get it, so that a program already on the list is not turned into a finding by the reload.
    knownFor = () => null,
    options = {},
} = {}) {
    if (!store?.db) throw new Error('createScanCoordinator needs the store.');
    const cfg = { ...DEFAULTS, ...options };
    const evidence = createEvidenceStore({
        db: store.db, transaction: store.transaction, dir: evidenceDirectory(root), scratchDir: scratchDirectory(root), limitBytes: evidenceLimitBytes, now, fsImpl: evidenceFs,
    });
    const db = store.db;
    const statements = new Map();
    const stmt = (sql) => {
        let prepared = statements.get(sql);
        if (!prepared) { prepared = db.prepare(sql); statements.set(sql, prepared); }
        return prepared;
    };

    const persisted = store.getMeta('scanner') || {};
    const health = {
        reported: false, available: null, reason: '', yaraVersion: persisted.yaraVersion ?? null, ruleSetVersion: persisted.ruleSetVersion ?? null,
        lastHeartbeatAt: null, worker: null,
    };
    // The cached results are valid for the version that the scanner itself reported in a heartbeat; the one read from the
    // database at start is only a guess about a scanner that may have been given other rules since.
    let versionConfirmed = false;
    const confirmedVersion = () => (versionConfirmed ? health.ruleSetVersion : null);
    // Coverage that was lost, by reason: { count, lastAt }. `degraded` while the latest one is inside the window.
    const gaps = new Map();
    const gapRows = new Map();
    // The gaps inside the window are rebuilt from the records, so that a restart does not clear `degraded`; the counts are
    // those of the records in the window (each row counts its program's gaps).
    try {
        const inWindow = stmt(`SELECT detail, SUM(count) AS n, MAX(last_at) AS last FROM scan_entries WHERE kind = ? AND detail IN (${GAP_REASONS.map(() => '?').join(', ')}) AND last_at >= ? GROUP BY detail`)
            .all(SCAN_ENTRY.unavailable, ...GAP_REASONS, now() - cfg.coverageWindowMs);
        for (const row of inWindow) gaps.set(row.detail, { count: Number(row.n), lastAt: Number(row.last) });
    } catch { /* the scanner's tables are not there (a core without a scanner) */ }
    let gapPending = 0;
    try { gapPending = Number(stmt('SELECT COUNT(*) AS n FROM scan_gap_queue').get().n); } catch { gapPending = 0; }
    const stats = {
        requested: 0, cachedHits: 0, scanned: 0, matched: 0, failed: 0, retried: 0, dropped: 0, queueFull: 0, skippedUnavailable: 0, coalesced: 0, rescans: 0,
        evidenceStored: 0, evidenceFull: 0, entries: 0, lastScanAt: null, restored: 0, restoreOverflow: 0, overflowJobs: 0,
    };
    let evidenceFull = Boolean(store.getMeta('scannerEvidenceFull'));

    const queue = [];
    const jobs = new Map();
    // Keys of the jobs that hold the requesters past the limit of the first job for a file (`<key>#2`, `<key>#3`, ...).
    const overflowKeys = new Set();
    const leased = new Map();
    const failures = new Map();
    const clean = new Set();
    // `<sha256>:<finding id>` of every tie that is known to be kept: a program that keeps raising findings (rewriting its
    // arguments) does not cost a database round trip each time.
    const tied = new Set();
    let lastFetchError = null;
    const events = [];

    let transactionJournal = null;
    function beginTransaction() {
        if (transactionJournal) throw new Error('Scanner transaction already active');
        transactionJournal = { stats: { ...stats }, counter, gapPending, events: [...events], gaps: new Map([...gaps].map(([k, v]) => [k, { ...v }])), gapRows: new Map(), jobs: new Map(), newJobs: [], clean: [], tied: [] };
    }
    function rememberJob(job) {
        if (transactionJournal && !transactionJournal.jobs.has(job) && !transactionJournal.newJobs.includes(job)) {
            transactionJournal.jobs.set(job, job.requesters.map((req) => ({ ...req, findingIds: [...req.findingIds] })));
        }
    }
    function commitTransaction() { transactionJournal = null; }
    function rollbackTransaction() {
        const journal = transactionJournal;
        if (!journal) return;
        Object.assign(stats, journal.stats); counter = journal.counter; gapPending = journal.gapPending;
        events.splice(0, events.length, ...journal.events);
        gaps.clear(); for (const [k, v] of journal.gaps) gaps.set(k, v);
        for (const [k, v] of journal.gapRows) { if (v === undefined) gapRows.delete(k); else gapRows.set(k, v); }
        for (const [job, requesters] of journal.jobs) job.requesters = requesters;
        for (const job of journal.newJobs) { dequeue(job); jobs.delete(job.key); overflowKeys.delete(job.key); }
        for (const [set, key, had] of [...journal.clean, ...journal.tied].reverse()) { if (had) set.add(key); else set.delete(key); }
        transactionJournal = null;
    }
    function setMembership(set, key, present, log) {
        if (transactionJournal) transactionJournal[log].push([set, key, set.has(key)]);
        if (present) set.add(key); else set.delete(key);
    }

    function track(agent, rule, saved) {
        if (saved.created || saved.raised) events.push({ id: saved.id, agent, rule, created: saved.created === true, raised: saved.raised === true });
        return saved;
    }

    function noteCoverage(reason, at, n = 1) {
        const gap = gaps.get(reason) || { count: 0, lastAt: 0 };
        gap.count += n;
        gap.lastAt = Math.max(gap.lastAt, at);
        gaps.set(reason, gap);
    }

    function coverageView(at) {
        const counts = {};
        const lastAt = {};
        const reasons = [];
        for (const [reason, gap] of [...gaps].sort((a, b) => a[0].localeCompare(b[0]))) {
            counts[reason] = gap.count;
            lastAt[reason] = gap.lastAt;
            if (at - gap.lastAt <= cfg.coverageWindowMs) reasons.push(reason);
        }
        return { degraded: reasons.length > 0, reasons, counts, lastAt, windowMs: cfg.coverageWindowMs };
    }

    function announce() {
        if (!events.length) return;
        const batch = events.splice(0);
        try { onFindings(batch); } catch { /* an observer never stops the scanner */ }
    }
    let counter = 0;
    let lastMaintain = 0;
    let maintaining = false;

    // ----- findings and entries -----

    function viewOf({ state, which, sha256, rulesVersion = null, scannedAt = null, bytes = null, matches = [], evidenceState = null, reason = null, cached = false }) {
        const view = { state, which, sha256, rulesVersion, scannedAt, bytes, cached };
        if (matches.length) { view.matchCount = matches.length; view.matches = matches.slice(0, cfg.matchesShown); }
        if (reason) view.reason = reason;
        if (evidenceState) view.evidence = evidenceState;
        return view;
    }

    function attach(ids, view) {
        for (const id of ids) {
            try { store.setFindingField(id, 'scan', view); } catch { /* the finding was removed by retention */ }
        }
    }

    function requesterOf({ program, which, agent, at, state, ctx, findingIds }) {
        const snapshot = structuredClone(program);
        return {
            id: { pid: program.pid, start: program.start, gen: program.gen ?? 1 },
            agent, which, at, state, ctx,
            program: snapshot,
            key: baseline.programKey(snapshot),
            findingIds: [...new Set((findingIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))],
        };
    }

    function ruleContext(req) {
        if (req.ctx) return req.ctx;
        const row = store.listAgents().find((agent) => agent.agent === req.agent);
        return { mode: row?.mode ?? 'strict', ownerKind: req.program?.owner?.kind ?? 'unknown', exceptions: new Set(row?.exceptions ?? []) };
    }

    // The three entries. A Medium finding only where the baseline says so (strict agent's own tree, outside the normal
    // list); everywhere else the entry is recorded with the program and raises nothing.
    function recordEntry(req, kind, reason, { sha256 = null, at = now() } = {}) {
        stats.entries += 1;
        const treatment = baseline.scanEntryTreatment(req.program, { ...(req.state || {}), now: at });
        const state = kind === SCAN_ENTRY.privateLocation ? 'not-scanned' : kind === SCAN_ENTRY.refused ? 'refused' : 'unavailable';
        const view = viewOf({ state, which: req.which, sha256, reason, scannedAt: at });
        const ids = [...req.findingIds];
        if (treatment === 'finding') {
            const title = req.which === 'exe' && kind === SCAN_ENTRY.refused ? 'Program file could not be scanned' : ENTRY_TITLES[kind];
            const saved = track(req.agent, kind, store.upsertFinding({
                agent: req.agent, rule: kind, key: `${req.key}|${req.which}`, severity: 'medium', title,
                program: findingProgram(req.program), owner: findingOwner(req.program.owner), facts: { which: req.which, reason, sha256 }, at,
            }));
            ids.push(Number(saved.id));
        } else {
            stmt(`INSERT INTO scan_entries (agent, key, which, kind, sha256, detail, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
                ON CONFLICT(agent, key, which, kind) DO UPDATE SET count = count + 1, last_at = excluded.last_at, sha256 = excluded.sha256, detail = excluded.detail`)
                .run(req.agent, req.key, req.which, kind, sha256, text(reason, 300), at, at);
        }
        attach(ids, view);
    }

    // A file that was not scanned because of this monitor's own limits (the queue, the busy limit, the requester limit). It is
    // a record of the gap, whatever the agent's mode: a strict agent's program is not a Medium finding because the scanner was
    // overloaded, and an agent could otherwise raise findings against its neighbours by flooding.
    function recordGap(req, reason, { sha256 = null, at = now() } = {}) {
        noteCoverage(reason, at);
        stats.entries += 1;
        // A flood of distinct programs would add a row for each, for 30 days. Past `gapRowsPerAgent` rows for one agent the
        // gaps are counted in one row for the agent and the reason (the program is then named only by the finding it has, if any).
        let key = req.key;
        if (!stmt('SELECT 1 AS found FROM scan_entries WHERE agent = ? AND key = ? AND which = ? AND kind = ?').get(req.agent, key, req.which, SCAN_ENTRY.unavailable)) {
            let rows = gapRows.get(req.agent);
            if (rows === undefined) {
                rows = Number(stmt(`SELECT COUNT(*) AS n FROM scan_entries WHERE agent = ? AND kind = ? AND detail IN (${GAP_REASONS.map(() => '?').join(', ')})`).get(req.agent, SCAN_ENTRY.unavailable, ...GAP_REASONS).n);
            }
            if (rows >= cfg.gapRowsPerAgent) key = `(many programs: ${reason})`;
            else rows += 1;
            if (transactionJournal && !transactionJournal.gapRows.has(req.agent)) transactionJournal.gapRows.set(req.agent, gapRows.get(req.agent));
            gapRows.set(req.agent, rows);
        }
        stmt(`INSERT INTO scan_entries (agent, key, which, kind, sha256, detail, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(agent, key, which, kind) DO UPDATE SET count = count + 1, last_at = excluded.last_at, sha256 = excluded.sha256, detail = excluded.detail`)
            .run(req.agent, key, req.which, SCAN_ENTRY.unavailable, sha256, reason, at, at);
        attach(req.findingIds, viewOf({ state: 'unavailable', which: req.which, sha256, reason, scannedAt: at }));
        // The program is kept to be asked again when there is room (queue full, busy limit): the processor asks only once for
        // a file, and a program that is still running would otherwise never be scanned.
        if (RETRY_REASONS.has(reason) && sha256 && gapPending < cfg.gapQueueLimit) {
            stmt('INSERT INTO scan_gap_queue (sha256, which, reason, at, requester) VALUES (?, ?, ?, ?, ?)')
                .run(sha256, req.which, reason, at, JSON.stringify(serializeRequester(req)));
            gapPending += 1;
        }
    }

    // Asks again, oldest first and at most as many as the queue has room for, for the programs that missed it. The program
    // goes through the usual request: if it has exited the Router says so and it ends in the usual "scan unavailable" entry.
    function requeueGaps(at) {
        if (gapPending <= 0 || health.available !== true) return 0;
        const room = cfg.queueLimit - queue.length;
        if (room <= 0) return 0;
        // A program whose job stayed busy for the whole busy limit waits that long again: the Router is not asked again at once.
        const rows = stmt(`SELECT id, sha256, which, requester FROM scan_gap_queue WHERE reason <> 'busy-timeout' OR at <= ? ORDER BY id LIMIT ?`).all(at - cfg.busyMaxMs, room);
        let asked = 0;
        for (const row of rows) {
            let requester = null;
            try { requester = JSON.parse(row.requester); } catch { requester = null; }
            store.transaction(() => {
                stmt('DELETE FROM scan_gap_queue WHERE id = ?').run(row.id);
                gapPending -= 1;
                if (!requester?.program || typeof requester.agent !== 'string' || (row.which !== 'exe' && row.which !== 'script')) return;
                asked += 1;
                requestInner({
                    program: requester.program, which: row.which, agent: requester.agent, at,
                    state: { ...(requester.state || {}), known: knownFor(requester.agent) || { exact: () => false, byExe: () => false, byName: () => [] } },
                    findingIds: Array.isArray(requester.findingIds) ? requester.findingIds : [],
                });
            });
        }
        return asked;
    }

    function raiseResult(req, scanRecord, at) {
        const ids = [...req.findingIds];
        const scan = { which: req.which, sha256: scanRecord.sha256, matches: scanRecord.matches };
        for (const hit of rules.evaluateScanRules(scan, ruleContext(req))) {
            const saved = track(req.agent, hit.rule, store.upsertFinding({
                agent: req.agent, rule: hit.rule, key: req.key, severity: hit.severity, title: hit.title,
                program: findingProgram(req.program), owner: findingOwner(req.program.owner), facts: hit.facts, at,
            }));
            ids.push(Number(saved.id));
        }
        return [...new Set(ids)];
    }

    // The health finding for evidence storage, on the transition only.
    function markEvidenceFull(full, at) {
        if (full === evidenceFull) return;
        evidenceFull = full;
        store.setMeta('scannerEvidenceFull', full);
        if (!full) return;
        stats.evidenceFull += 1;
        track(self, HEALTH_RULES.storage, store.upsertFinding({
            agent: self, rule: HEALTH_RULES.storage, key: 'evidence-storage', severity: 'high', title: 'Monitor storage nearly full',
            // Like the processor's storage finding: a new crossing is a new occurrence (the state is kept in meta, so a restart
            // that finds the storage still full is not one).
            facts: { area: 'evidence', ...evidence.usage() }, event: `crossing:${at}`, reopen: true, at,
        }));
    }

    // ----- results and the cache -----

    function cachedResult(sha256, version) {
        if (!version) return null;
        if (clean.has(`${version}:${sha256}`)) return { matches: [], scannedAt: null, bytes: null, rulesVersion: version };
        const row = stmt('SELECT matches, scanned_at, bytes FROM scan_results WHERE sha256 = ? AND rules_version = ?').get(sha256, version);
        if (!row) return null;
        let matches = [];
        try { matches = JSON.parse(row.matches); } catch { matches = []; }
        if (matches.length === 0) rememberClean(version, sha256);
        return { matches, scannedAt: row.scanned_at, bytes: row.bytes, rulesVersion: version };
    }

    function rememberClean(version, sha256) {
        if (clean.size >= CLEAN_CACHE_MAX) setMembership(clean, clean.values().next().value, false, 'clean');
        setMembership(clean, `${version}:${sha256}`, true, 'clean');
    }

    function storeResult({ sha256, rulesVersion, matches, bytes, at }) {
        stmt(`INSERT INTO scan_results (sha256, rules_version, scanned_at, bytes, matches) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(sha256, rules_version) DO UPDATE SET scanned_at = excluded.scanned_at, bytes = excluded.bytes, matches = excluded.matches`)
            .run(sha256, rulesVersion, at, bytes ?? null, JSON.stringify(matches));
        if (matches.length === 0) rememberClean(rulesVersion, sha256);
        else clean.delete(`${rulesVersion}:${sha256}`);
    }

    // A result that is already known (the cache, or a copy the report just made): findings for every requester, evidence state
    // from what is held.
    function markTied(sha256, ids) {
        if (tied.size > 100_000 && !transactionJournal) tied.clear();
        for (const id of ids) setMembership(tied, `${sha256}:${id}`, true, 'tied');
    }

    // A result that is already known (the cache, or a copy the report just made): findings for every requester, and the copy
    // that is held, if any, linked to all of them, clean result or not (a finding raised after the scan still protects it).
    function applyKnownResult(requesters, result, { sha256, which, evidenceView = null, cached }) {
        const at = now();
        const matched = result.matches.length > 0;
        const plans = requesters.map((req) => ({ req, ids: raiseResult(req, { sha256, matches: result.matches }, at) }));
        const everyId = [...new Set(plans.flatMap((plan) => plan.ids))];
        let view = evidenceView;
        if (!view && (matched || everyId.length)) {
            view = evidence.has(sha256)
                ? { state: 'stored', bytes: evidence.get(sha256).bytes }
                : (matched ? { state: 'not-kept', note: 'evidence not kept: no copy is held' } : null);
        }
        if (view?.state === 'stored' && everyId.length) { evidence.link(sha256, everyId); markTied(sha256, everyId); }
        for (const plan of plans) {
            if (!plan.ids.length) continue;
            attach(plan.ids, viewOf({
                state: matched ? 'matched' : 'clean', which, sha256, rulesVersion: result.rulesVersion, scannedAt: result.scannedAt, bytes: result.bytes,
                matches: result.matches, evidenceState: view, cached,
            }));
        }
        return { ids: everyId, view };
    }

    // ----- queue -----

    // ----- the queue in the database -----
    // A pending fetch is a row of `scan_queue` from the moment it is queued until its final outcome, so that a core restart does
    // not lose it (the stream client reconnects with its cursor and gets a replay, not a snapshot: a program whose scan was
    // queued would otherwise never be scanned). The closures of a requester (the rule context, the normal list) are not
    // stored; the reload rebuilds them. Re-scans of held copies are not stored: they are derived from the evidence table.

    function serializeRequester(req) {
        const state = req.state || {};
        return {
            id: req.id, agent: req.agent, which: req.which, at: req.at, key: req.key, program: req.program, findingIds: req.findingIds,
            evidenceOnly: req.evidenceOnly === true,
            state: { mode: state.mode ?? null, ownerKind: state.ownerKind ?? null, origin: state.origin ?? null, nested: state.nested ?? null, learningUntil: state.learningUntil ?? null },
        };
    }

    // An insert or an update by job key, so that a batch of the processor that was rolled back and is replayed writes it again.
    function persistJob(job) {
        if (job.kind !== 'fetch') return;
        stmt(`INSERT INTO scan_queue (job_key, sha256, which, refetch, enqueued_at, requesters) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_key) DO UPDATE SET requesters = excluded.requesters`)
            .run(job.key, job.sha256, job.which, job.refetch ? 1 : 0, job.createdAt, JSON.stringify(job.requesters.map(serializeRequester)));
    }

    function forgetJob(job) {
        if (job.kind === 'fetch') stmt('DELETE FROM scan_queue WHERE job_key = ?').run(job.key);
    }

    // Reloads the rows in their order, in front of what was queued since the process started. Rows past the queue limit are
    // counted as an overflow (and removed, so that they are not counted again at the next start).
    function restoreQueue() {
        const restored = [];
        let overflow = 0;
        const at = now();
        for (const row of stmt('SELECT job_key, sha256, which, refetch, requesters FROM scan_queue ORDER BY rowid').all()) {
            if (jobs.has(row.job_key)) continue;
            let requesters = [];
            try { requesters = JSON.parse(row.requesters); } catch { requesters = []; }
            requesters = (Array.isArray(requesters) ? requesters : []).filter((req) => req?.id && req.program && typeof req.agent === 'string' && (req.which === 'exe' || req.which === 'script'));
            if (requesters.length === 0 || !SHA256_PATTERN.test(String(row.sha256))) { stmt('DELETE FROM scan_queue WHERE job_key = ?').run(row.job_key); continue; }
            if (queue.length + restored.length >= cfg.queueLimit) {
                overflow += 1;
                // The programs of a job that cannot be reloaded are not scanned: each one is recorded, not only counted, and the
                // row goes in the same transaction, so that a row is never removed without its record.
                store.transaction(() => {
                    for (const lost of requesters) recordGap({ ...lost, findingIds: Array.isArray(lost.findingIds) ? lost.findingIds : [] }, 'queue-full', { sha256: row.sha256, at });
                    stmt('DELETE FROM scan_queue WHERE job_key = ?').run(row.job_key);
                });
                continue;
            }
            const job = newJob('fetch', row.sha256, row.which, at);
            job.key = row.job_key;
            job.refetch = row.refetch === 1;
            job.requesters = requesters.map((req) => ({
                ...req, ctx: null,
                state: { ...(req.state || {}), known: knownFor(req.agent) || { exact: () => false, byExe: () => false, byName: () => [] } },
            }));
            restored.push(job);
        }
        for (const job of restored) { jobs.set(job.key, job); if (job.key.includes('#')) overflowKeys.add(job.key); }
        queue.unshift(...restored);
        stats.restored += restored.length;
        stats.queueFull += overflow;
        stats.restoreOverflow += overflow;
        return { restored: restored.length, overflow };
    }

    // `at` and `requesters` are for the record of what is lost; a copy-only job (the findings exist already) has no entry to make.
    function enqueue(job, at = now()) {
        if (queue.length >= cfg.queueLimit) {
            stats.queueFull += 1;
            // A re-scan of a held copy is only put off to the next maintenance; a file to fetch is lost.
            if (job.kind === 'fetch') {
                const asked = job.requesters.filter((req) => !req.evidenceOnly);
                for (const req of asked) recordGap(req, 'queue-full', { sha256: job.sha256, at });
                // A copy that is only to be kept for findings that exist already has no program to record, but the gap is real.
                if (asked.length === 0) noteCoverage('queue-full', at);
            }
            return false;
        }
        queue.push(job);
        jobs.set(job.key, job);
        if (transactionJournal) transactionJournal.newJobs.push(job);
        persistJob(job);
        return true;
    }

    function dequeue(job) {
        const at = queue.indexOf(job);
        if (at >= 0) queue.splice(at, 1);
    }

    function finishJob(job) {
        dequeue(job);
        leased.delete(job.id);
        jobs.delete(job.key);
        overflowKeys.delete(job.key);
        forgetJob(job);
    }

    function newJob(kind, sha256, which, at) {
        counter += 1;
        return {
            id: `j${at}-${counter}`, key: `${kind}:${sha256}:${which ?? ''}`, kind, sha256, which, requesters: [], attempts: 0, busyAttempts: 0, firstBusyAt: null,
            notBefore: 0, createdAt: at, leaseUntil: null, keep: false,
        };
    }

    // A failed fetch is a fact about one program (the Router answers for a program: its location, whether it changed or
    // exited), so the window is keyed by the program's identity. Keyed by the bytes it would suppress the scan of the same
    // file by every other program, and a decoy that fails on purpose would keep a file from ever being scanned.
    function failureKey(req, sha256) {
        return `${req.agent}|${sha256}|${req.which}|${req.id.pid}:${req.id.start}:${req.id.gen}`;
    }

    // The processor's entry point. `input` = { program, which, agent, at?, state?, ctx?, findingIds? }:
    //   program     the stream Program (with the fingerprint of the file in question);
    //   which       'exe' or 'script';
    //   agent       the qualified agent reference, 'ploinky' or 'unknown';
    //   state       the baseline state of the program (what the processor gives baseline.decide), for scanEntryTreatment;
    //   ctx         the rule context (exceptions, mode), for evaluateScanRules;
    //   findingIds  findings already raised for this program: a copy of the file is kept for them.
    function request(input) {
        const result = requestInner(input);
        // Raised inside the processor's transaction: handed back for the processor to announce once it has committed.
        return events.length ? { ...result, events: events.splice(0) } : result;
    }

    function requestInner(input) {
        const { program, which } = input || {};
        if (!program || (which !== 'exe' && which !== 'script')) return { queued: false, reason: 'bad_request' };
        const at = Number.isFinite(input.at) ? input.at : now();
        const file = program[which];
        if (which === 'script' && program.script?.status !== 'found') {
            if (program.script?.status !== 'exited-before-read') return { queued: false, reason: 'no_script' };
            if (health.available === false) return { queued: false, reason: 'scanner_unavailable' };
            recordEntry(requesterOf({ ...input, at }), SCAN_ENTRY.unavailable, 'exited-before-read', { at });
            return { queued: false, reason: 'entry' };
        }
        const fingerprint = file?.fingerprint;
        if (!fingerprint) return { queued: false, reason: 'no_fingerprint' };
        stats.requested += 1;
        if (health.available === false) { stats.skippedUnavailable += 1; return { queued: false, reason: 'scanner_unavailable' }; }
        // A program that starts again and again (a loop around `sleep 0.1`) asks again and again: a file that is known to be
        // clean costs one set lookup.
        const confirmed = confirmedVersion();
        if (!fingerprint.unavailable && !(input.findingIds?.length) && confirmed && clean.has(`${confirmed}:${fingerprint.sha256}`)) {
            stats.cachedHits += 1;
            return { queued: false, reason: 'cached' };
        }
        const ids = (input.findingIds || []).map(Number);
        if (!fingerprint.unavailable && SHA256_PATTERN.test(fingerprint.sha256 || '') && ids.length && confirmed && clean.has(`${confirmed}:${fingerprint.sha256}`) && evidence.has(fingerprint.sha256) && ids.every((id) => tied.has(`${fingerprint.sha256}:${id}`))) {
            stats.cachedHits += 1;
            return { queued: false, reason: 'tied' };
        }
        const req = requesterOf({ ...input, at });
        if (fingerprint.unavailable) {
            // The Router could not fingerprint the file: its reason decides the entry (plan 4.3 "Further entries").
            const kind = fingerprint.unavailable === 'exited-before-read' ? SCAN_ENTRY.unavailable : SCAN_ENTRY.refused;
            recordEntry(req, kind, text(fingerprint.unavailable, 64), { at });
            return { queued: false, reason: 'entry' };
        }
        const sha256 = fingerprint.sha256;
        if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return { queued: false, reason: 'bad_fingerprint' };

        const cached = cachedResult(sha256, confirmedVersion());
        if (cached) {
            stats.cachedHits += 1;
            const applied = applyKnownResult([req], cached, { sha256, which, cached: true });
            // A finding raised after the file was scanned clean (the program was deleted while it ran, it used a core for five
            // minutes, it rewrote its arguments): the file was not kept, and the Router can usually still hand it over. Fetch
            // it again for the copy alone; the findings are already written.
            if (applied.ids.length === 0 || evidence.has(sha256)) return { queued: false, reason: 'cached' };
            return enqueueCopy(req, applied.ids, sha256, which, at);
        }
        const failed = failures.get(failureKey(req, sha256));
        if (failed && at - failed.at < cfg.failureWindowMs) {
            // This program's own fetch failed a moment ago: not fetched again, but not silent either.
            stats.coalesced += 1;
            recordEntry(req, failed.entry, failed.reason, { sha256, at });
            return { queued: false, reason: 'recent_failure' };
        }

        const key = `fetch:${sha256}:${which}`;
        const family = familyOf(key);
        if (family.length) {
            for (const job of family) {
                const same = job.requesters.find((other) => other.id.pid === req.id.pid && other.id.start === req.id.start && other.id.gen === req.id.gen);
                if (same) {
                    rememberJob(job);
                    for (const id of req.findingIds) if (!same.findingIds.includes(id)) same.findingIds.push(id);
                    persistJob(job);
                    return { queued: true, job: job.id, joined: true };
                }
            }
            const room = family.find((job) => job.requesters.length < cfg.requestersPerJob);
            if (room) {
                rememberJob(room);
                room.requesters.push(req);
                persistJob(room);
                return { queued: true, job: room.id, joined: true };
            }
            return enqueueOverflow(key, req, sha256, which, at);
        }
        const job = newJob('fetch', sha256, which, at);
        job.requesters.push(req);
        if (!enqueue(job, at)) return { queued: false, reason: 'queue_full' };
        return { queued: true, job: job.id };
    }

    // The jobs that wait for one file: the first, and the ones that took the requesters past its limit.
    function familyOf(key) {
        const family = [];
        const first = jobs.get(key);
        if (first) family.push(first);
        for (const other of overflowKeys) {
            const job = other.startsWith(`${key}#`) ? jobs.get(other) : null;
            if (job) family.push(job);
        }
        return family;
    }

    // Every job for the file is full. The program is not left out (the programs that fill a job could be decoys that all fail,
    // and then nobody would have judged the file for the one that runs): it waits in a job of its own for the same file, which
    // the lease-time cache check answers without a second hand-over when the first one has been scanned.
    function enqueueOverflow(key, req, sha256, which, at, { refetch = false } = {}) {
        let n = 2;
        while (jobs.has(`${key}#${n}`)) n += 1;
        const job = newJob('fetch', sha256, which, at);
        job.key = `${key}#${n}`;
        job.refetch = refetch;
        job.requesters.push(req);
        if (!enqueue(job, at)) return { queued: false, reason: 'queue_full' };
        overflowKeys.add(job.key);
        stats.overflowJobs += 1;
        return { queued: true, job: job.id, overflow: true };
    }

    function enqueueCopy(req, ids, sha256, which, at) {
        const key = `fetch:${sha256}:${which}`;
        const copyRequester = { ...req, findingIds: ids, evidenceOnly: true };
        const family = familyOf(key);
        const room = family.find((job) => !leased.has(job.id) && job.requesters.length < cfg.requestersPerJob);
        if (room) {
            rememberJob(room);
            room.requesters.push(copyRequester);
            persistJob(room);
            return { queued: true, job: room.id, joined: true, copy: true };
        }
        if (family.length) return { ...enqueueOverflow(key, copyRequester, sha256, which, at, { refetch: true }), copy: true };
        const job = newJob('fetch', sha256, which, at);
        job.refetch = true;
        job.requesters.push(copyRequester);
        if (!enqueue(job, at)) return { queued: false, reason: 'queue_full' };
        return { queued: true, job: job.id, copy: true };
    }

    // ----- the worker's side: next job, report -----

    function scheduleRescan() {
        const version = confirmedVersion();
        if (!version) return 0;
        let added = 0;
        for (const row of evidence.staleFor(version)) {
            const key = `evidence:${row.sha256}:`;
            if (jobs.has(key)) continue;
            const failed = failures.get(`evidence|${row.sha256}`);
            if (failed && now() - failed.at < cfg.failureWindowMs) continue;
            const job = newJob('evidence', row.sha256, null, now());
            if (!enqueue(job)) break;
            added += 1;
        }
        stats.rescans += added;
        return added;
    }

    function reclaim(at, { all = false } = {}) {
        for (const job of [...leased.values()]) {
            if (!all && job.leaseUntil > at) continue;
            leased.delete(job.id);
            job.leaseUntil = null;
            job.attempts += 1;
            if (job.attempts >= cfg.retryAttempts) { failJob(job, { outcome: 'scanner_lost', kind: 'unavailable', detail: 'The scanner stopped before it reported.' }, at); continue; }
            job.notBefore = at + cfg.retryBaseMs * job.attempts;
            queue.unshift(job);
        }
    }

    function noteHeartbeat(heartbeat, at) {
        health.lastHeartbeatAt = at;
        health.worker = text(heartbeat?.worker, 64);
        health.reported = true;
        health.available = heartbeat?.available === true;
        health.reason = health.available ? '' : (text(heartbeat?.reason, 300) || 'The scanner is not available.');
        if (!health.available) return;
        health.yaraVersion = text(heartbeat?.yaraVersion, 64);
        const version = text(heartbeat?.ruleSetVersion, 100);
        // From here the cached results of this version are the scanner's own word, not the last one that was stored.
        versionConfirmed = Boolean(version);
        if (version && version !== health.ruleSetVersion) {
            health.ruleSetVersion = version;
            store.setMeta('scanner', { ruleSetVersion: version, yaraVersion: health.yaraVersion, at });
            scheduleRescan();
        }
    }

    // The worker asks for work and, in the same call, says whether it can scan. Returns { job } with job null when there is
    // nothing to do or the scanner is not available. Everything the worker takes is leased; one job at a time.
    function next(heartbeat = {}) {
        try { return nextInner(heartbeat); } finally { announce(); }
    }

    function nextInner(heartbeat) {
        const at = now();
        noteHeartbeat(heartbeat, at);
        // The worker takes one job at a time, so a job it still holds when it asks again is lost (it restarted, or its report
        // never arrived): back to the queue.
        if (leased.size) reclaim(at, { all: true });
        maintainSoon(at);
        if (!health.available) return { job: null };
        requeueGaps(at);
        for (let i = 0; i < queue.length; i += 1) {
            const job = queue[i];
            if (job.notBefore > at) continue;
            if (job.kind === 'fetch' && !job.refetch) {
                const cached = cachedResult(job.sha256, confirmedVersion());
                if (cached) {
                    queue.splice(i, 1);
                    finishJob(job);
                    stats.cachedHits += 1;
                    for (const req of job.requesters) {
                        const applied = applyKnownResult([req], cached, { sha256: job.sha256, which: job.which, cached: true });
                        if (applied.ids.length && !evidence.has(job.sha256)) enqueueCopy(req, applied.ids, job.sha256, job.which, at);
                    }
                    i -= 1;
                    continue;
                }
            }
            queue.splice(i, 1);
            job.leaseUntil = at + cfg.leaseMs;
            leased.set(job.id, job);
            const payload = { jobId: job.id, kind: job.kind, sha256: job.sha256 };
            if (job.kind === 'fetch') {
                payload.which = job.which;
                payload.ids = job.requesters.slice(0, cfg.idsPerJob).map((req) => req.id);
                payload.keep = job.requesters.some((req) => req.findingIds.length > 0);
                payload.maxBytes = SIZE_LIMITS[job.which];
            }
            return { job: payload };
        }
        return { job: null };
    }

    // ----- failures -----
    // What a failed fetch or scan becomes. A fetch is made for one program at a time (the Router answers about a program: its
    // location, whether it changed or exited), so most failures are facts about the requester that was tried, not about the
    // file: that requester gets its entry and leaves the job, and the job goes on with the ones that were not tried yet,
    // among them the programs that joined while the scanner held it. Only what is a fact about the bytes themselves (the
    // scanner failing on them, a scanner that was lost with them) ends the job for every requester that is left.

    // Outcomes that are about the requester that was tried: the program changed or exited (`program`), the location was
    // refused for it, monitoring of its agent was switched off, the transfer for it did not verify, the file is too large
    // (`refused`).
    const PER_REQUESTER = new Set(['program', 'off', 'unavailable', 'refused']);
    const FAILURE_KINDS = new Set(['program', 'off', 'refused', 'retry', 'busy', 'unavailable', 'error']);

    function entryFor(job, failure) {
        if (failure.outcome === 'restricted_location' && job.which === 'script') return SCAN_ENTRY.privateLocation;
        if (failure.kind === 'refused' || failure.outcome === 'read_timeout' || failure.outcome === 'scan_failed') return SCAN_ENTRY.refused;
        return SCAN_ENTRY.unavailable;
    }

    // The entry of one requester whose fetch failed, and the window that keeps the same program from being fetched again.
    function failRequester(job, req, failure, at) {
        if (failure.kind === 'off') return;
        const entry = entryFor(job, failure);
        const reason = text(failure.detail || failure.outcome, 200);
        failures.set(failureKey(req, job.sha256), { at, entry, reason });
        recordEntry(req, entry, reason, { sha256: job.sha256, at });
    }

    // What the job still has for every requester: the end of the job.
    function failJob(job, failure, at = now()) {
        finishJob(job);
        stats.failed += 1;
        if (job.kind === 'evidence') { failures.set(`evidence|${job.sha256}`, { at }); return; }
        for (const req of job.requesters) failRequester(job, req, failure, at);
    }

    // The requesters of `job` that an attempt of the worker was made for. An id the job does not hold says nothing; when no
    // attempt names a requester the first one is taken, so that every failure removes someone and a job cannot loop.
    function triedBy(job, id) {
        if (!id || !Number.isSafeInteger(id.pid) || !Number.isSafeInteger(id.start) || !Number.isSafeInteger(id.gen)) return [];
        return job.requesters.filter((req) => req.id.pid === id.pid && req.id.start === id.start && req.id.gen === id.gen);
    }

    function settleAttempt(job, attempt, at) {
        const tried = triedBy(job, attempt.id);
        for (const req of tried) failRequester(job, req, attempt, at);
        job.requesters = job.requesters.filter((req) => !tried.includes(req));
        return tried.length;
    }

    // The requester of the last attempt, or the first one when the report does not name one the job holds.
    function settleLast(job, failure, last, at) {
        if (settleAttempt(job, { ...failure, id: last?.id }, at)) return;
        const first = job.requesters.shift();
        if (first) failRequester(job, first, failure, at);
    }

    // The job goes on with the requesters that are left (immediately: nothing is waited for), or ends when there are none.
    function goOn(job, at) {
        if (job.requesters.length === 0) {
            finishJob(job);
            stats.failed += 1;
            return { state: 'failed' };
        }
        job.attempts = 0;
        job.firstBusyAt = null;
        job.busyAttempts = 0;
        job.notBefore = at;
        job.leaseUntil = null;
        leased.delete(job.id);
        persistJob(job);
        queue.unshift(job);
        return { state: 'retry' };
    }

    function dropBusy(job, at) {
        finishJob(job);
        stats.failed += 1;
        for (const req of job.requesters) {
            stats.dropped += 1;
            recordGap(req, 'busy-timeout', { sha256: job.sha256, at });
        }
    }

    async function reportFailure(job, failure, at, attempts = []) {
        const kind = failure.kind;
        if (kind !== 'busy') job.firstBusyAt = null;
        if (job.kind === 'fetch' && attempts.length > 1) {
            // The attempts before the last one all ended in an outcome about their own requester (the worker goes on only then):
            // the counters of the retries belong to the requester that is tried now.
            for (const attempt of attempts.slice(0, -1)) settleAttempt(job, attempt, at);
            job.attempts = 0;
            job.busyAttempts = 0;
        }
        const last = attempts.at(-1) || null;
        if (kind === 'error') {
            // A problem of the request, the credentials or this host says nothing about the file: no finding, no entry. The
            // job is retried a few times and then dropped, and the code stays visible in the health of the scanner.
            lastFetchError = { outcome: failure.outcome, detail: text(failure.detail, 200), at };
            job.attempts += 1;
            if (job.attempts < cfg.retryAttempts) {
                stats.retried += 1;
                job.notBefore = at + cfg.retryBaseMs * 2 ** (job.attempts - 1);
                job.leaseUntil = null;
                leased.delete(job.id);
                persistJob(job);
                queue.unshift(job);
                return { state: 'retry' };
            }
            // Not a statement about a program (none of the Router's refusals about a program is an `error`, see OUTCOMES), so trying
            // the next requester would meet the same thing: the job ends, and every program in it is counted as not covered.
            const lost = job.requesters;
            finishJob(job);
            stats.dropped += 1;
            for (const req of lost) recordGap(req, 'fetch-error', { sha256: job.sha256, at });
            if (lost.length === 0) noteCoverage('fetch-error', at);
            return { state: 'dropped' };
        }
        if (kind === 'retry') {
            job.attempts += 1;
            if (job.attempts < cfg.retryAttempts) {
                stats.retried += 1;
                job.notBefore = at + cfg.retryBaseMs * 2 ** (job.attempts - 1);
                job.leaseUntil = null;
                leased.delete(job.id);
                persistJob(job);
                queue.unshift(job);
                return { state: 'retry' };
            }
            // The reader keeps failing for this requester: "could not be scanned" for it, and the others are still to be tried.
            if (job.kind !== 'fetch') { failJob(job, { ...failure, kind: 'refused' }, at); return { state: 'failed' }; }
            settleLast(job, { ...failure, kind: 'refused' }, last, at);
            return goOn(job, at);
        }
        if (kind === 'busy') {
            job.busyAttempts += 1;
            // The limit counts from the first time the Router said "busy", not from the time the job was queued: a job that
            // waited for a scanner that was not running has not been refused for ten minutes.
            job.firstBusyAt ??= at;
            if (at - job.firstBusyAt > cfg.busyMaxMs) { dropBusy(job, at); return { state: 'dropped' }; }
            stats.retried += 1;
            job.notBefore = at + Math.min(60_000, 2000 * job.busyAttempts);
            job.leaseUntil = null;
            leased.delete(job.id);
            persistJob(job);
            queue.unshift(job);
            return { state: 'retry' };
        }
        if (job.kind === 'fetch' && PER_REQUESTER.has(kind)) {
            settleLast(job, failure, last, at);
            return goOn(job, at);
        }
        failJob(job, failure, at);
        return { state: 'failed' };
    }

    async function reportScanned(job, report, at) {
        const rulesVersion = text(report.rulesVersion, 100) || health.ruleSetVersion;
        if (!rulesVersion) throw new Error('A scan result needs its rule-set version.');
        const matches = cleanMatches(report.matches, cfg.maxMatchesStored);
        const bytes = Number.isSafeInteger(report.bytes) ? report.bytes : null;
        stats.scanned += 1;
        if (matches.length) stats.matched += 1;
        stats.lastScanAt = at;
        store.transaction(() => storeResult({ sha256: job.sha256, rulesVersion, matches, bytes, at }));
        const result = { matches, scannedAt: at, bytes, rulesVersion };

        if (job.kind === 'evidence') {
            finishJob(job);
            evidence.setRulesVersion(job.sha256, rulesVersion);
            const row = evidence.get(job.sha256);
            if (!matches.length || !row) return { state: 'scanned', matched: matches.length > 0 };
            const context = row.context || {};
            const program = { ...(context.program || { pid: 0, start: 0, gen: 1 }), owner: context.owner ?? context.program?.owner ?? null };
            const req = {
                id: { pid: program.pid ?? 0, start: program.start ?? 0, gen: program.gen ?? 1 }, agent: context.agent || 'unknown', which: row.which || 'exe', at,
                state: null, ctx: null, program, key: context.key || `evidence:${job.sha256}`,
                findingIds: evidence.linkedFindings(job.sha256),
            };
            store.transaction(() => {
                applyKnownResult([req], result, { sha256: job.sha256, which: req.which, evidenceView: { state: 'stored', bytes: row.bytes }, cached: false });
            });
            return { state: 'scanned', matched: true };
        }

        const requesters = job.requesters;
        finishJob(job);
        const matched = matches.length > 0;
        const plans = [];
        store.transaction(() => {
            for (const req of requesters) plans.push({ req, ids: req.evidenceOnly ? [...req.findingIds] : raiseResult(req, { sha256: job.sha256, matches }, at) });
        });
        const everyId = [...new Set(plans.flatMap((plan) => plan.ids))];
        let view = null;
        const scratch = report.scratch && typeof report.scratch.name === 'string' ? report.scratch : null;
        if (scratch && (matched || everyId.length > 0)) {
            const first = requesters[0];
            const adopted = await evidence.adopt({
                scratchName: scratch.name, sha256: job.sha256, bytes: Number(scratch.bytes), which: job.which, rulesVersion, findingIds: everyId,
                context: first ? { agent: first.agent, key: first.key, program: findingProgram(first.program), owner: findingOwner(first.program.owner) } : null,
            });
            if (adopted.state === 'stored' || adopted.state === 'exists') {
                stats.evidenceStored += adopted.state === 'stored' ? 1 : 0;
                view = { state: 'stored', bytes: evidence.get(job.sha256)?.bytes ?? null };
                markTied(job.sha256, everyId);
                if (evidenceFull) store.transaction(() => markEvidenceFull(false, at));
            } else if (adopted.state === 'storage-full') {
                view = { state: 'storage-full', note: 'evidence not kept: storage full' };
                store.transaction(() => markEvidenceFull(true, at));
            } else {
                view = { state: 'not-kept', note: `evidence not kept: ${adopted.reason || 'copy refused'}` };
            }
        } else if (!scratch && everyId.length && !evidence.has(job.sha256) && !job.refetch) {
            for (const plan of plans) if (plan.ids.length) enqueueCopy(plan.req, plan.ids, job.sha256, job.which, at);
            view = { state: 'not-kept', note: 'evidence copy pending' };
        } else if (matched || everyId.length) {
            view = evidence.has(job.sha256) ? { state: 'stored', bytes: evidence.get(job.sha256).bytes } : { state: 'not-kept', note: 'evidence not kept: no copy was handed over' };
            if (view.state === 'stored' && everyId.length) evidence.link(job.sha256, everyId);
        }
        store.transaction(() => {
            for (const plan of plans) {
                if (!plan.ids.length) continue;
                attach(plan.ids, viewOf({ state: matched ? 'matched' : 'clean', which: job.which, sha256: job.sha256, rulesVersion, scannedAt: at, bytes, matches, evidenceState: view }));
            }
        });
        return { state: 'scanned', matched, evidence: view?.state ?? null, findingIds: everyId };
    }

    // The per-program results of a failed fetch: `[{ id, outcome, kind, detail }]`, in the order they were tried, the last one
    // being the failure that ended the lease. Only what the lease offered is believed (a report names programs the job holds or
    // is ignored), and at most as many as one lease holds. A report without them stands for its last attempt alone.
    function attemptsOf(list, failure) {
        const out = [];
        for (const item of Array.isArray(list) ? list.slice(0, cfg.idsPerJob) : []) {
            const id = item?.id;
            if (!id || !Number.isSafeInteger(id.pid) || !Number.isSafeInteger(id.start) || !Number.isSafeInteger(id.gen)) continue;
            out.push({ id: { pid: id.pid, start: id.start, gen: id.gen }, outcome: text(item.outcome, 64) || 'request_failed', kind: FAILURE_KINDS.has(item.kind) ? item.kind : 'error', detail: text(item.detail, 200) });
        }
        // The last attempt is the failure itself, whatever the list says about it.
        if (out.length) out[out.length - 1] = { ...out[out.length - 1], outcome: failure.outcome, kind: failure.kind, detail: failure.detail };
        return out;
    }

    // What the worker reports for the job it was given:
    //   { jobId, outcome: 'scanned', rulesVersion, bytes, matches, scratch?: { name, bytes } }
    //   { jobId, outcome: 'fetch_failed', fetch: { outcome, kind?, detail? }, attempts?: [{ id, outcome, kind, detail }] }
    //   { jobId, outcome: 'scan_failed', reason, detail }
    async function report(input) {
        try { return await reportInner(input); } finally { announce(); }
    }

    async function reportInner(input) {
        const at = now();
        const job = leased.get(input?.jobId);
        if (!job) {
            // A late report of a lease that was reclaimed: its scratch file is not wanted any more.
            return { state: 'unknown_job' };
        }
        if (input.outcome === 'scanned') {
            try {
                return await reportScanned(job, input, at);
            } catch (error) {
                // An internal failure while the result was being applied: the job is not retried by the next start either.
                leased.delete(job.id);
                jobs.delete(job.key);
                overflowKeys.delete(job.key);
                forgetJob(job);
                stats.dropped += 1;
                throw error;
            }
        }
        if (input.outcome === 'fetch_failed') {
            const fetch = input.fetch || {};
            const outcome = text(fetch.outcome, 64) || 'request_failed';
            const failure = { outcome, kind: FAILURE_KINDS.has(fetch.kind) ? fetch.kind : 'error', detail: text(fetch.detail, 200) };
            return reportFailure(job, failure, at, attemptsOf(input.attempts, failure));
        }
        if (input.outcome === 'scan_failed') {
            // The scanner failed on the verified bytes, which every requester of the job shares: a statement about the file.
            failJob(job, { outcome: 'scan_failed', kind: 'refused', detail: text(`${input.reason || 'scan_failed'}: ${input.detail || ''}`, 200) }, at);
            return { state: 'failed' };
        }
        return reportFailure(job, { outcome: 'bad_report', kind: 'error', detail: 'unknown report outcome' }, at);
    }

    // ----- maintenance and removal -----

    function expireView(sha256, linked, state) {
        for (const id of linked) {
            const finding = store.getFinding(id);
            if (!finding?.scan) continue;
            store.setFindingField(id, 'scan', { ...finding.scan, evidence: { state, note: `evidence ${state}` } });
        }
    }

    async function maintain(at = now()) {
        lastMaintain = at;
        const retentionDays = getRetentionDays();
        const expired = await evidence.purgeExpired(retentionDays, at, (sha256, linked) => store.transaction(() => expireView(sha256, linked, 'expired')));
        const removed = store.transaction(() => ({
            clean: Number(stmt(`DELETE FROM scan_results WHERE matches = '[]' AND scanned_at < ?`).run(at - cfg.cleanCacheDays * MS_DAY).changes),
            old: Number(stmt('DELETE FROM scan_results WHERE scanned_at < ?').run(at - cfg.findingsDays * MS_DAY).changes),
            entries: Number(stmt('DELETE FROM scan_entries WHERE last_at < ?').run(at - cfg.entriesDays * MS_DAY).changes),
        }));
        for (const [key, failed] of failures) if (at - failed.at > cfg.failureWindowMs) failures.delete(key);
        // The per-agent counts of gap rows are counted again from the table at the next gap, and what is kept for later does
        // not outlive the records.
        gapRows.clear();
        stmt('DELETE FROM scan_gap_queue WHERE at < ?').run(at - cfg.entriesDays * MS_DAY);
        gapPending = Number(stmt('SELECT COUNT(*) AS n FROM scan_gap_queue').get().n);
        reclaim(at);
        requeueGaps(at);
        announce();
        if (versionConfirmed) scheduleRescan();
        return { expired: expired.length, ...removed };
    }

    function maintainSoon(at) {
        if (maintaining || at - lastMaintain < cfg.maintainEveryMs) return;
        maintaining = true;
        maintain(at).catch(() => {}).finally(() => { maintaining = false; });
    }

    // An administrator deletes a copy: by fingerprint, or every copy of a finding. The deletion is written down before any
    // file goes: `intend(shas)` runs in the same transaction as the expiry of the findings' views (the caller writes its
    // "delete intended" audit row there), and only then are the files removed. A failure midway leaves the intent and the
    // views as they are and carries what was already deleted in `error.deleted`, for the caller to record the result.
    async function removeEvidence({ sha256 = null, findingId = null, intend = null } = {}) {
        const targets = new Set();
        if (sha256) targets.add(sha256);
        if (findingId !== null && findingId !== undefined) for (const sha of evidence.evidenceOfFinding(findingId)) targets.add(sha);
        const plan = [...targets].filter((sha) => evidence.has(sha)).map((sha) => ({ sha, linked: evidence.linkedFindings(sha) }));
        if (plan.length === 0) return [];
        store.transaction(() => {
            intend?.(plan.map((item) => item.sha));
            for (const { sha, linked } of plan) expireView(sha, linked, 'deleted');
        });
        const deleted = [];
        try {
            for (const { sha } of plan) {
                await evidence.remove(sha);
                for (const key of tied) if (key.startsWith(`${sha}:`)) tied.delete(key);
                deleted.push(sha);
            }
        } catch (error) {
            if (error && typeof error === 'object') error.deleted = deleted;
            throw error;
        }
        return deleted;
    }

    function healthView(at = now()) {
        let state = 'unknown';
        if (health.reported) {
            if (at - health.lastHeartbeatAt > cfg.heartbeatStaleMs) state = 'not-running';
            else state = health.available ? 'ok' : 'unavailable';
        }
        return {
            state,
            reason: state === 'unavailable' ? health.reason : state === 'not-running' ? 'The scanner has not reported for more than 30 seconds.' : '',
            ruleSetVersion: health.ruleSetVersion,
            yaraVersion: health.yaraVersion,
            lastHeartbeatAt: health.lastHeartbeatAt,
            queued: queue.length,
            inFlight: leased.size,
            lastScanAt: stats.lastScanAt,
            lastFetchError,
            // What the scanner could not cover (a full queue, a Router that stayed busy, too many programs for one file, a job
            // that could not be fetched): `degraded` while the latest such gap is inside `windowMs` (a day), `reasons` those
            // gaps, `counts` all of them since this process started.
            coverage: coverageView(at),
            stats: { ...stats },
            evidence: { ...evidence.usage(), state: evidenceFull ? 'full' : 'ok' },
        };
    }

    // Start-up: the files and the rows agree, and the evidence area exists.
    let starting = null;
    function start() {
        starting ||= evidence.reconcile().then((result) => ({ ok: true, ...result, queue: restoreQueue() }));
        return starting;
    }

    function isClean(sha256) {
        const version = health.available === true ? confirmedVersion() : null;
        if (!version || typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return false;
        const cached = cachedResult(sha256, version);
        return Boolean(cached && cached.matches.length === 0);
    }

    return {
        request, next, report, maintain, removeEvidence, start, beginTransaction, commitTransaction, rollbackTransaction,
        health: healthView,
        isClean,
        evidence,
        get ruleSetVersion() { return health.ruleSetVersion; },
        get stats() { return stats; },
        queueLength: () => queue.length,
    };
}

// One coordinator per store: the processor (through its `scans` option) and the ops handlers of core share it. The first
// call fixes the options.
const instances = new WeakMap();

export function scansFor(store, options = {}) {
    let scans = instances.get(store.db);
    if (!scans) {
        scans = createScanCoordinator({ store, ...options });
        instances.set(store.db, scans);
    }
    return scans;
}
