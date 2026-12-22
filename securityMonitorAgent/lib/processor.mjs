// The per-record pipeline of the core process (plan 4.3 "Processing order for each record"): switch, fixed rules, normal
// list, finding upsert with dedupe. The rule and baseline functions arrive by injection (lib/rules.mjs and
// lib/baseline.mjs in production), so the pipeline is tested with fakes.
//
//   const processor = createProcessor({ store, rules, baseline, self, now });
//   processor.processBatch([{ record, unnumbered }, ...]);   // one transaction; the cursor is committed with its effects
//   processor.tick(at);                                       // settles programs whose fingerprints did not arrive
//
// Everything is decided on the time of the record (`record.at`), not on the clock: the learning windows, the hourly
// counters and the stored times use one time base, so a replay or a recorded day behaves as the live stream would.
import { MS_HOUR, MS_MINUTE, LIMITS, QUALIFIED_AGENT, SELF_AGENT } from './settings.mjs';
import { fail } from './errors.mjs';
import { pathKey } from './learn.mjs';
import { METRICS, METRIC_KEYS, evaluateResources, summarizeCoverage } from './resourceAlerts.mjs';
import { COMMAND_RULES } from './rules.mjs';
import { FILE_COVERAGE_CLEARED_META, commandIdentity } from './store.mjs';
import { createBehavior } from './behavior/coordinator.mjs';
import { samePolicyLists } from './streamClient.mjs';

export const SETTLE_MS = 5000;
// An agent stopped through the stop button may still show programs while its container goes down.
export const STOP_GRACE_MS = 60_000;
// A stop request whose outcome never came is settled from what the stream shows for this long. Ploinky's disable waits up to
// 10 minutes for a busy workspace and one more for the network lock before it removes the container; what happens to the agent
// after that is no evidence that the request was ever sent. A disable that has to queue again can take longer: its outcome then
// stays unknown here unless Ploinky's answer arrives.
export const STOP_PENDING_MS = 15 * MS_MINUTE;
const MAX_LIVE_PROGRAMS = 50_000;
// Programs judged known by path that are gone (exited or retired) while the answer for their executable is still to come.
export const MAX_PROVISIONAL = 10_000;

const ENTRY_TITLES = Object.freeze({
    'new-program': 'Never-seen program in a strict agent',
    'program-changed': 'Known program changed on disk',
    'code-script-low': 'First-seen script on a writable code mount',
    'ploinky-new-program': 'Never-seen program among Ploinky\'s own',
    'unknown-owner': 'Program whose owner could not be determined',
    'agent-image-changed': 'The image reference of the agent changed',
    'program-unverifiable': 'Known program changed or could not be verified',
});
const R5_KINDS = new Set(['ploinky-new-program', 'unknown-owner']);

export const HEALTH_RULES = Object.freeze({
    foreignHolder: 'foreign-grant-holder',
    foreignPolicy: 'foreign-policy',
    storage: 'monitor-storage-nearly-full',
    tooManyPrograms: 'too-many-programs',
    runningAgain: 'disabled-agent-running',
});

// The occurrence a `foreign-policy` finding stands for: the revision of the list in force. The processor and the core
// (the stream client's stale-revision answer) raise the same finding and must name the same occurrence.
export const foreignPolicyEvent = (revision) => `revision:${revision}`;

function isDatabaseError(error) {
    return typeof error?.code === 'string' && error.code.startsWith('ERR_SQLITE');
}

function text(value, limit = 300) {
    return typeof value === 'string' ? value.slice(0, limit) : null;
}

function defaultExeKey(program) {
    const sha = program?.exe?.fingerprint?.sha256;
    return sha ? `exe=sha256:${sha}` : program?.exe?.path ? `exe=path:${program.exe.path}` : `exe=name:${program?.name ?? ''}`;
}

// The agent a program belongs to for the switch and the normal list.
export function agentOf(owner) {
    if (owner?.kind === 'agent' && typeof owner.agent === 'string' && QUALIFIED_AGENT.test(owner.agent)) return owner.agent;
    if (owner?.kind === 'ploinky') return 'ploinky';
    return 'unknown';
}

// What a finding keeps of a program: the identity and the published facts, not the whole stream object.
export function findingProgram(program) {
    const exe = program?.exe || {};
    const script = program?.script || {};
    const file = (value) => {
        const out = { path: value.path ?? null, location: value.location ?? null, dirWorldWritable: value.dirWorldWritable ?? null };
        if (value.status !== undefined) out.status = value.status;
        if (value.pathWithheld) out.pathWithheld = true;
        if (value.deleted !== undefined) out.deleted = value.deleted;
        if (value.memory) out.memory = true;
        if (value.fingerprint) out.fingerprint = value.fingerprint;
        return out;
    };
    return {
        pid: program.pid, start: program.start, gen: program.gen, name: text(program.name, 256),
        cmd: program.cmd ? { text: text(program.cmd.text, 4096), rawLength: program.cmd.rawLength ?? null, args: program.cmd.args ?? null, truncated: program.cmd.truncated === true } : null,
        signals: program.signals && typeof program.signals === 'object' && !Array.isArray(program.signals) ? program.signals : null,
        exe: file(exe), script: file(script),
        uid: program.uid ?? null, origin: program.origin ?? null, nested: program.nested === true,
    };
}

export function findingOwner(owner) {
    if (!owner) return null;
    return {
        kind: owner.kind, agent: owner.agent ?? null, container: owner.container ?? null, instance: owner.instance ?? null,
        enableGeneration: owner.enableGeneration ?? null, imageRef: owner.imageRef ?? null, imageId: owner.imageId ?? null, canary: owner.canary === true,
    };
}

export function createProcessor({
    store,
    rules,
    baseline,
    self = SELF_AGENT,
    now = () => Date.now(),
    settleMs = SETTLE_MS,
    limits = LIMITS,
    onPolicyEcho = () => {},
    behaviorRelease = {},
    onBehaviorInvalidated = () => {},
    // Called after a batch (or a settle pass) has been committed, with the program findings that are new, were raised or were
    // opened again: `[{ id, agent, rule, created, raised, reopened }]`. Nothing here may block or fail the record path.
    onFindings = () => {},
    // The scanner's coordinator (lib/scanner/coordinator.mjs, `scansFor`). `scans.request(...)` is synchronous and does no I/O.
    scans = null,
    checkEveryMs = 10_000,
    maxProvisional = MAX_PROVISIONAL,
} = {}) {
    const exeKeyOf = typeof baseline.exeKey === 'function' ? baseline.exeKey : defaultExeKey;
    // The path a known entry keeps for the script: the published one whatever the status (lib/baseline.mjs scriptPathOf).
    const baselineScriptPath = typeof baseline.scriptPathOf === 'function' ? baseline.scriptPathOf : (program) => (program?.script?.status === 'found' ? program.script.path ?? null : null);
    let settings = store.readSettings();
    let resourcesEnabled = METRIC_KEYS.some(key => settings.resourceAlerts[key].enabled);
    let knownBad = new Set(settings.knownBad);
    let cursor = store.getCursor();
    let cursorDirty = false;
    let lastRecordAt = 0;
    let lastLimitCheck = 0;
    const stats = { records: 0, duplicates: 0, droppedOff: 0, orphans: 0, errors: 0, evicted: 0, provisionalEvicted: 0, lastError: null };

    const agents = new Map();
    const known = new Map();
    let journal = null;
    class TransactionMap extends Map {
        order = new Map();
        nextOrder = 0;
        remember(key) {
            if (!journal) return;
            let changes = journal.maps.get(this);
            if (!changes) { changes = new Map(); journal.maps.set(this, changes); }
            if (!changes.has(key)) changes.set(key, this.has(key)
                ? { present: true, value: this.get(key), order: this.order.get(key) } : { present: false });
        }
        set(key, value) {
            this.remember(key);
            if (!this.has(key)) this.order.set(key, this.nextOrder++);
            return super.set(key, value);
        }
        delete(key) { this.remember(key); this.order.delete(key); return super.delete(key); }
        restore(changes) {
            for (const [key, prior] of changes) {
                if (prior.present) { super.set(key, prior.value); this.order.set(key, prior.order); }
                else { super.delete(key); this.order.delete(key); }
            }
            const entries = [...this.entries()].sort((a, b) => this.order.get(a[0]) - this.order.get(b[0]));
            super.clear();
            for (const [key, value] of entries) super.set(key, value);
        }
    }
    const live = new TransactionMap();
    const pending = new TransactionMap();
    const counters = new Map();
    const touched = new Map();
    // Stops whose agent may reappear: `{ id, outcomeAt, dueAt }` per agent. Stops whose outcome is not known yet (no outcome
    // recorded, or no answer): `{ id, instance, requestedAt }` per agent, settled from what the stream shows (P2).
    const stopped = new Map();
    const unsettled = new Map();
    // Counter keys in use per agent (capped, I3), and the agents whose "too many distinct programs" finding was raised.
    const counterKeys = new Map();
    const capRaised = new Set();
    // B3: a program judged known by path stays findable until the answer for its executable arrives, also once it is gone.
    const provisional = new TransactionMap();
    // Whether the live table holds every program: after a complete snapshot (of everything, or of one agent) since the
    // state was last rebuilt. Only then is "no program of an instance is left" evidence that the instance is gone.
    // `stale` holds the scopes ('all' or an agent) in which records were lost since their last complete snapshot.
    const coverage = { all: false, agents: new Set(), stale: new Set() };
    const exceptionSets = new WeakMap();
    const signatures = new TransactionMap();
    let cpu = rules.createCpuWindow();
    let collecting = null;
    // Findings raised in the transaction that is open; they are announced once it has committed and dropped on a rollback.
    const emitted = new Map();
    const behavior = store.db?.prepare("SELECT 1 FROM sqlite_master WHERE name='behavior_agents'").get() ? createBehavior({
        store, now, getAgent: ref => agents.get(ref), livePrograms: () => live.values(), settings: () => settings,
        isKnown: (ref, program) => known.get(ref)?.byKey.has(baseline.programKey(program)) === true,
        emit: event => emitted.set(event.id, event), release: behaviorRelease, invalidated: onBehaviorInvalidated,
    }) : null;

    function touchEntry(entry) {
        if (!journal || !entry || journal.entries.has(entry)) return;
        // A snapshot can cover thousands of unchanged processes. Published metadata is
        // replaced as a whole by adoptPublished, and applyFingerprint replaces the file
        // object. Keep the prior file references and copy only mutable state for rollback.
        journal.entries.set(entry, {
            ...entry, program: { ...entry.program }, fp: { ...entry.fp },
            findingIds: new Set(entry.findingIds),
            resources: entry.resources && structuredClone(entry.resources),
        });
    }
    function beginMemory() {
        journal = { maps: new Map(), entries: new Map(), cpuValues: new Map(), cursor, cursorDirty, lastRecordAt, stats: { ...stats },
            collecting, coverage: structuredClone(coverage),
            stopped: structuredClone(stopped), unsettled: structuredClone(unsettled) };
        cpu.beginTransaction?.();
        scans?.beginTransaction?.();
        behavior?.beginTransaction();
    }
    function commitMemory() {
        cpu.commitTransaction?.();
        scans?.commitTransaction?.();
        behavior?.commitTransaction();
        journal = null;
    }
    function rollbackMemory() {
        behavior?.rollbackTransaction();
        scans?.rollbackTransaction?.();
        cpu.rollbackTransaction?.();
        const saved = journal;
        journal = null;
        for (const [entry, prior] of saved.entries) Object.assign(entry, prior);
        // A later record may have taken a full snapshot after the first CPU-only update.
        for (const [entry, seconds] of saved.cpuValues) entry.cpuSeconds = seconds;
        for (const [map, changes] of saved.maps) map.restore(changes);
        cursor = saved.cursor; cursorDirty = saved.cursorDirty; lastRecordAt = saved.lastRecordAt;
        Object.assign(stats, saved.stats);
        collecting = saved.collecting;
        coverage.all = saved.coverage.all; coverage.agents = saved.coverage.agents; coverage.stale = saved.coverage.stale;
        counters.clear(); touched.clear(); emitted.clear();
        loadState();
        stopped.clear(); for (const [key, value] of saved.stopped) stopped.set(key, value);
        unsettled.clear(); for (const [key, value] of saved.unsettled) unsettled.set(key, value);
    }

    // ----- state the database holds, kept in memory -----

    function loadState() {
        agents.clear();
        known.clear();
        for (const row of store.listAgents()) agents.set(row.agent, row);
        for (const entry of store.loadKnown()) indexKnown(entry);
        loadCounterKeys();
        capRaised.clear();
        for (const finding of store.listFindings({ rule: HEALTH_RULES.tooManyPrograms, limit: 100_000 })) capRaised.add(finding.agent);
        refreshStops();
    }

    function loadCounterKeys() {
        counterKeys.clear();
        for (const row of store.counterKeys()) keysOf(row.agent).add(row.key);
    }

    function keysOf(agent) {
        let keys = counterKeys.get(agent);
        if (!keys) {
            keys = new Set();
            counterKeys.set(agent, keys);
        }
        return keys;
    }

    function indexOf(agent) {
        let index = known.get(agent);
        if (!index) {
            index = { byKey: new Map(), byExe: new Map(), byName: new Map() };
            known.set(agent, index);
        }
        return index;
    }

    function indexKnown(entry) {
        const index = indexOf(entry.agent);
        index.byKey.set(entry.key, entry);
        index.byExe.set(entry.exeKey, (index.byExe.get(entry.exeKey) || 0) + 1);
        if (entry.name) {
            const list = index.byName.get(entry.name) || [];
            list.push(entry);
            index.byName.set(entry.name, list);
        }
    }

    function unindexKnown(agent, key) {
        const index = known.get(agent);
        const entry = index?.byKey.get(key);
        if (!entry) return;
        index.byKey.delete(key);
        const left = (index.byExe.get(entry.exeKey) || 1) - 1;
        if (left > 0) index.byExe.set(entry.exeKey, left); else index.byExe.delete(entry.exeKey);
        const list = (index.byName.get(entry.name) || []).filter((item) => item.key !== key);
        if (list.length) index.byName.set(entry.name, list); else index.byName.delete(entry.name);
    }

    function knownApi(agent) {
        const index = indexOf(agent);
        return {
            exact: (key) => index.byKey.has(key),
            byExe: (exeKey) => index.byExe.has(exeKey),
            byName: (name) => index.byName.get(name) || [],
        };
    }

    // The view of the stream is current while its last record is no older than this (the page's stale-stream limit).
    const STREAM_CURRENT_MS = 15_000;

    // An agent that Ploinky said it disabled may show programs while its container goes down (STOP_GRACE_MS). A stop that
    // was settled from observation (the instance was seen gone or replaced) has no such grace.
    function dueAt(stop) {
        const at = Number(stop.outcomeAt) || 0;
        return stop.observed ? at : at + STOP_GRACE_MS;
    }

    function refreshStops() {
        stopped.clear();
        unsettled.clear();
        for (const finding of store.disabledStops()) {
            const list = stopped.get(finding.agent) || [];
            list.push({ id: finding.id, requestId: finding.stop.requestId, outcomeAt: Number(finding.stop.outcomeAt) || 0, dueAt: dueAt(finding.stop) });
            stopped.set(finding.agent, list);
        }
        for (const finding of store.unsettledStops()) {
            const list = unsettled.get(finding.agent) || [];
            const target = finding.stop.target || finding.owner;
            list.push({ id: finding.id, requestId: finding.stop.requestId, instance: typeof target?.instance === 'string' ? target.instance : '', requestedAt: Number(finding.stop.requestedAt), absentAtRequest: finding.stop.targetAbsent === true, ...(finding.stop.gapAt != null ? { afterGap: true } : {}) });
            unsettled.set(finding.agent, list);
        }
    }

    // A stop without a known outcome becomes "disabled (observed)" when the stream shows that the instance it named is gone
    // (a new instance of the agent, or no program of it left), and "not disabled (observed)" when the first complete snapshot
    // after a gap still lists that instance past the grace time. Audited like the AI's raise. Past STOP_PENDING_MS nothing is
    // concluded any more (expireStops).
    //
    // A stop whose target the monitor already saw gone when the request was recorded (item.absentAtRequest) proves nothing
    // by that absence: Ploinky refuses such a request as stale, so the observation settles it as stale_target. It is not
    // "disabled", arms no running-again check, and the instance that replaced the target is not a reappearance.
    function settleStop(agent, item, seen, at, requested = 'disabled') {
        const absent = item.absentAtRequest === true && requested === 'disabled';
        const outcome = absent ? 'stale_target' : requested;
        const observed = absent ? 'absent-at-request' : seen;
        const finding = store.getFinding(item.id);
        const rest = (unsettled.get(agent) || []).filter((other) => other !== item);
        if (rest.length) unsettled.set(agent, rest); else unsettled.delete(agent);
        if (!finding?.stop || finding.stop.resumedAt || finding.stop.requestId !== item.requestId) return;
        const stop = { ...finding.stop, outcome, observed, outcomeAt: at };
        store.setFindingStop(item.id, stop);
        store.addAudit({ at, actorId: 'internal:monitor', actorName: 'monitor', action: 'finding.stop_observed', subject: String(item.id), detail: { agent, requestId: item.requestId ?? null, outcome, observed, ...(absent ? { seen } : {}), previousOutcome: finding.stop.outcome ?? null } });
        // "Not disabled": the agent never stopped, so nothing it runs later is a reappearance.
        if (outcome !== 'disabled') return;
        const list = stopped.get(agent) || [];
        list.push({ id: item.id, requestId: item.requestId, outcomeAt: at, dueAt: dueAt(stop) });
        stopped.set(agent, list);
    }

    function settleWhere(agent, observed, at, test, outcome = 'disabled') {
        // Nothing is concluded about an agent whose monitoring is off: its programs are not reported.
        if (!isMonitored(agent)) return 0;
        let settled = 0;
        for (const item of [...(unsettled.get(agent) || [])]) {
            if (at >= item.requestedAt && test(item)) { settleStop(agent, item, observed, at, outcome); settled += 1; }
        }
        return settled;
    }

    // On the time of the records, like every other decision: a request whose wait is over keeps its unknown outcome. Ploinky's own
    // late answer to it, which the page records, still counts.
    function expireStops(at) {
        for (const [agent, items] of [...unsettled]) {
            const due = items.filter((item) => at - item.requestedAt > STOP_PENDING_MS);
            if (!due.length) continue;
            const rest = items.filter((item) => !due.includes(item));
            if (rest.length) unsettled.set(agent, rest); else unsettled.delete(agent);
            for (const item of due) {
                const stop = store.getFinding(item.id)?.stop;
                if (!stop || stop.requestId !== item.requestId) continue;
                store.setFindingStop(item.id, { ...stop, expiredAt: at });
                store.addAudit({ at, actorId: 'internal:monitor', actorName: 'monitor', action: 'finding.stop_expired', subject: String(item.id), detail: { agent, requestId: item.requestId ?? null, outcome: stop.outcome ?? null } });
            }
        }
    }

    function instanceLive(agent, instance) {
        for (const entry of live.values()) if (entry.agent === agent && entry.exitAt === null && entry.program.owner?.instance === instance) return true;
        for (const entry of pending.values()) if (entry.agent === agent && entry.exitAt === null && entry.program.owner?.instance === instance) return true;
        return false;
    }

    // Whether the monitor's own view shows the instance a stop request names as gone right now: its table is complete for the
    // agent, no records were lost since, and the stream is current. Unknown is not gone: any doubt answers false.
    function stopTargetAbsent(agent, instance, at) {
        if (typeof instance !== 'string' || instance === '' || !isMonitored(agent)) return false;
        if (!(coverage.all || coverage.agents.has(agent)) || coverage.stale.has('all') || coverage.stale.has(agent)) return false;
        if (!lastRecordAt || at - lastRecordAt > STREAM_CURRENT_MS) return false;
        return !instanceLive(agent, instance);
    }

    // After an exit or a retirement: a stop whose instance has no program left is settled, when the live table is complete.
    function checkInstanceGone(agent, at) {
        if (!unsettled.has(agent) || !(coverage.all || coverage.agents.has(agent))) return;
        // Records were lost since the last complete snapshot: a program that started unseen may still run, so only the next
        // complete snapshot decides (the same rule as stopTargetAbsent).
        if (coverage.stale.has('all') || coverage.stale.has(agent)) return;
        settleWhere(agent, 'no-programs', at, (item) => item.instance !== '' && !instanceLive(agent, item.instance));
    }

    // ----- agents -----

    function virtualAgent(ref) {
        return { agent: ref, monitoring: true, mode: 'strict', exceptions: [], r6Enabled: true, scanPrivateHome: false, learningUntil: null, imageRef: null, imageId: null, lastReinstallAt: null, virtual: true };
    }

    // The row of an agent, made on the first call. Making it opens no learning window: an administrator can configure an
    // agent before it has ever run.
    function ensureRow(ref, at) {
        if (ref === 'unknown') return virtualAgent(ref);
        let row = agents.get(ref);
        if (!row) {
            row = store.ensureAgent(ref, at);
            agents.set(ref, row);
        }
        return row;
    }

    // The row of an agent a program belongs to. The first program ever seen of it opens its learning window (D10): a new
    // agent, and the first start of the monitor, learn.
    function agentRow(ref, at) {
        const row = ensureRow(ref, at);
        if (row.virtual || row.firstSeen !== null) return row;
        return updateAgent(ref, {
            firstSeen: at, lastSeen: at,
            learningUntil: Math.max(Number(row.learningUntil) || 0, at + settings.learningWindowHours * MS_HOUR),
            learningReason: 'new-agent',
        });
    }

    function updateAgent(ref, patch) {
        const prior = agents.get(ref);
        const row = store.updateAgent(ref, patch);
        if (resourcesEnabled && patch.exceptions) {
            resetResources(METRIC_KEYS.filter(key => {
                const { rule } = METRICS[key];
                return Boolean(prior?.exceptions.includes(rule)) !== row.exceptions.includes(rule);
            }), ref);
        }
        agents.set(ref, row);
        return row;
    }

    function isMonitored(ref) {
        if (ref === 'ploinky' || ref === 'unknown') return true;
        return agents.get(ref)?.monitoring !== false;
    }

    function exceptionsOf(row) {
        let set = exceptionSets.get(row);
        if (!set) {
            set = new Set(row.exceptions);
            exceptionSets.set(row, set);
        }
        return set;
    }

    function ctxFor(ref, program, row) {
        return {
            mode: ref === 'ploinky' || ref === 'unknown' ? 'strict' : row.mode,
            ownerKind: program.owner?.kind ?? 'unknown',
            exceptions: exceptionsOf(row),
            knownByName: (name) => knownApi(ref).byName(name),
            knownBad,
            r6Enabled: row.r6Enabled !== false,
        };
    }

    // The learning triggers of the baseline: an administrator's Reinstall, the same reference with another image id.
    function observeOwner(ref, owner, at, row) {
        if (owner?.kind !== 'agent' || row.virtual) return;
        const signature = `${owner.imageRef}|${owner.imageId}|${owner.lastReinstall?.at ?? ''}|${owner.lastReinstall?.actorKind ?? ''}`;
        if (signatures.get(ref) === signature) return;
        const first = row.imageRef === null && row.imageId === null;
        const patch = { imageRef: text(owner.imageRef, 512), imageId: text(owner.imageId, 128) };
        if (Number.isFinite(owner.lastReinstall?.at)) patch.lastReinstallAt = Math.max(Number(row.lastReinstallAt) || 0, owner.lastReinstall.at);
        if (!first) {
            const trigger = baseline.learningTrigger(
                { imageRef: row.imageRef, imageId: row.imageId, lastReinstallAt: row.lastReinstallAt },
                owner,
                { lastReinstall: owner.lastReinstall ?? null },
            );
            if (trigger?.learn) {
                patch.learningUntil = Math.max(Number(row.learningUntil) || 0, at + settings.relearnMinutes * MS_MINUTE);
                patch.learningReason = trigger.reason;
            }
            for (const item of trigger?.entries || []) {
                store.upsertFinding({
                    agent: ref, rule: item.kind, key: `${row.imageRef}>${owner.imageRef}`, severity: item.severity, title: ENTRY_TITLES[item.kind] || item.kind,
                    owner: findingOwner(owner), facts: { from: row.imageRef, to: owner.imageRef }, at,
                });
            }
        }
        updateAgent(ref, patch);
        signatures.set(ref, signature);
    }

    // ----- findings and counters -----

    // Names of the programs above this one, nearest first, from the programs that are running now (by `ppid`). A pid can be
    // reused, so the parent is the one that started last before the child did.
    function parentsOf(program) {
        const names = [];
        const visited = new Set();
        let ppid = program?.ppid;
        let before = program?.start;
        for (let depth = 0; depth < 8 && Number.isSafeInteger(ppid) && ppid > 0; depth += 1) {
            let best = null;
            for (const group of [live, pending]) {
                for (const candidate of group.values()) {
                    if (candidate.id.pid !== ppid || visited.has(candidate.idKey)) continue;
                    if (Number.isFinite(before) && candidate.id.start > before) continue;
                    if (!best || candidate.id.start > best.id.start) best = candidate;
                }
            }
            if (!best) break;
            visited.add(best.idKey);
            const name = text(best.program.name, 100);
            if (name) names.push(name);
            ppid = best.program.ppid;
            before = best.id.start;
        }
        return names;
    }

    // What the AI input reads besides the finding: the parents, the CPU seconds (from the R6 facts or the last usage record)
    // and every rule that matched this program, whichever finding it is stored under.
    function contextFor(entry, matched, facts) {
        const seconds = Number.isFinite(facts?.cpuSeconds) ? facts.cpuSeconds : entry.cpuSeconds;
        return {
            parents: parentsOf(entry.program),
            cpuSeconds: Number.isFinite(seconds) ? seconds : null,
            matchedRules: matched.slice(0, 12).map((item) => ({ rule: text(item.rule, 60), severity: item.severity, title: text(item.title, 200) })),
        };
    }

    function raise(entry, rule, severity, title, facts, at, key = entry.key, matched = [{ rule, severity, title }], process = null) {
        const result = store.upsertFinding({
            agent: entry.agent, rule, key, severity, title, process, byCommand: COMMAND_RULES.includes(rule),
            program: findingProgram(entry.program), owner: findingOwner(entry.program.owner), facts,
            // Worked out only for a finding that is new or shows another command: a repeat keeps the first one.
            context: () => contextFor(entry, matched, facts), at,
        });
        if (entry.findingIds) entry.findingIds.add(Number(result.id));
        // A finding raised after the program was judged and its file scanned (deleted while it ran, sustained CPU, rewritten
        // arguments) still needs its copy of the file: the scanner fetches it again if it has none.
        if (entry.scansRequested && !entry.deferScans) requestScans(entry, at);
        if (result.created || result.raised || result.reopened) {
            const known = emitted.get(result.id);
            emitted.set(result.id, {
                id: result.id, agent: entry.agent, rule, created: result.created || known?.created === true, raised: result.raised || known?.raised === true,
                ...(result.reopened || known?.reopened ? { reopened: true } : {}),
            });
        }
        return result;
    }

    function announce() {
        if (!emitted.size) return;
        const events = [...emitted.values()];
        emitted.clear();
        try { onFindings(events); } catch (error) { stats.errors += 1; stats.lastError = String(error?.message || error).slice(0, 200); }
    }

    function count(entry, field, at) {
        const hour = Math.floor(at / MS_HOUR);
        const key = `${entry.agent}\u0000${entry.counterKey}\u0000${hour}`;
        let cell = counters.get(key);
        if (!cell) {
            cell = { agent: entry.agent, key: entry.counterKey, hour, starts: 0, exits: 0 };
            counters.set(key, cell);
        }
        cell[field] += 1;
    }

    function flushCounters() {
        for (const cell of counters.values()) store.addCounter(cell.agent, cell.key, cell.hour, cell.starts, cell.exits);
        counters.clear();
        for (const [mapKey, at] of touched) {
            const [agent, key] = mapKey.split('\u0000');
            store.touchKnown(agent, key, at);
        }
        touched.clear();
    }

    // One Medium "too many distinct programs" finding per agent, whichever table reached the cap first.
    function raiseCap(agent, at) {
        if (capRaised.has(agent)) return;
        capRaised.add(agent);
        store.upsertFinding({
            agent, rule: HEALTH_RULES.tooManyPrograms, key: 'cap', severity: 'medium', title: 'Too many distinct programs',
            facts: { limit: limits.maxKnownProgramsPerAgent }, at,
        });
    }

    // The counter key of a program (I3). Its own key while the agent has fewer distinct counter keys than the cap, whatever
    // the decision; past the cap the executable's key, for up to as many executables again; past that one overflow key. So an
    // agent never has more than twice the cap plus one counter keys, whatever its programs are called.
    function counterKeyFor(entry, counted, at) {
        const cap = limits.maxKnownProgramsPerAgent;
        const keys = keysOf(entry.agent);
        const own = counted ? entry.key : `${entry.agent}|${exeKeyOf(entry.program)}`;
        if (keys.has(own)) return own;
        if (keys.size < cap) { keys.add(own); return own; }
        raiseCap(entry.agent, at);
        const byExe = `${entry.agent}|${exeKeyOf(entry.program)}`;
        if (keys.has(byExe)) return byExe;
        if (keys.size < 2 * cap) { keys.add(byExe); return byExe; }
        const overflow = `${entry.agent}|overflow`;
        keys.add(overflow);
        return overflow;
    }

    // M1: the entry of a program learned without a fingerprint takes this program's key and fingerprints.
    function upgradeKnown(entry, oldKey, at) {
        const row = knownRow(entry, at);
        if (oldKey) {
            store.upgradeKnown(entry.agent, oldKey, row);
            unindexKnown(entry.agent, oldKey);
        } else {
            store.insertKnown(row);
        }
        if (!indexOf(entry.agent).byKey.has(row.key)) indexKnown(store.getKnown(entry.agent, row.key) || row);
        touched.set(`${entry.agent}\u0000${row.key}`, at);
    }

    function knownRow(entry, at) {
        const program = entry.program;
        const scriptPath = baselineScriptPath(program);
        return {
            agent: entry.agent, key: entry.key, exeKey: exeKeyOf(program), name: text(program.name, 256),
            exePath: text(program.exe?.path, 1024), exeSha256: program.exe?.fingerprint?.sha256 ?? null,
            scriptPath: scriptPath === null ? null : text(scriptPath, 1024),
            scriptSha256: program.script?.status === 'found' ? (program.script.fingerprint?.sha256 ?? null) : null,
            // Why there is no executable fingerprint: the Router's final reason, or null while the answer had not come (D1).
            exeUnavailable: program.exe?.fingerprint?.sha256 ? null : text(program.exe?.fingerprint?.unavailable, 64),
            scriptUnavailable: program.script?.fingerprint?.sha256 ? null : text(program.script?.fingerprint?.unavailable, 64),
            firstSeen: at, lastSeen: at, at,
        };
    }

    function addKnown(entry, at) {
        const index = indexOf(entry.agent);
        if (index.byKey.has(entry.key)) { touched.set(`${entry.agent}\u0000${entry.key}`, at); return true; }
        if (index.byKey.size >= limits.maxKnownProgramsPerAgent) {
            raiseCap(entry.agent, at);
            return false;
        }
        const row = knownRow(entry, at);
        store.insertKnown(row);
        indexKnown(row);
        return true;
    }

    // ----- one program -----

    const idKeyOf = (id) => `${id.pid}:${id.start}:${id.gen}`;

    function expected(program) {
        const exe = program.exe?.fingerprint ? 'done' : 'wait';
        const script = program.script?.status === 'found' ? (program.script.fingerprint ? 'done' : 'wait') : 'none';
        return { exe, script };
    }

    function lookup(id) {
        const key = idKeyOf(id);
        return live.get(key) || pending.get(key) || provisional.get(key) || null;
    }

    // A program that leaves the live table while it is judged known by path only: kept (bounded) for its late answer.
    // Past the bound the oldest is dropped: its late answer will not be judged (D5). That is counted, and the first time it
    // happens a coverage note says so.
    function park(entry, at = lastRecordAt || now()) {
        if (!entry.finalized || !entry.provisional || live.has(entry.idKey) || pending.has(entry.idKey)) return;
        provisional.delete(entry.idKey);
        provisional.set(entry.idKey, entry);
        if (provisional.size <= maxProvisional) return;
        provisional.delete(provisional.keys().next().value);
        stats.provisionalEvicted += 1;
        if (stats.provisionalEvicted === 1) {
            store.addGap({ from: at, to: at, reason: 'degraded', scope: 'all', detail: 'coverage degraded: too many programs waited for a late fingerprint; some late answers are not judged', recordedAt: at });
        }
    }

    // `processStart` is when the process was seen to start, or null when it was found running.
    function seen(program, via, record, at, processStart = via === 'started' ? at : null) {
        if (!program || typeof program !== 'object' || !Number.isSafeInteger(program.pid) || !Number.isSafeInteger(program.start)) return null;
        const ref = agentOf(program.owner);
        if (!isMonitored(ref)) { stats.droppedOff += 1; return null; }
        const row = agentRow(ref, at);
        const idKey = `${program.pid}:${program.start}:${program.gen ?? 1}`;
        const existing = live.get(idKey) || pending.get(idKey);
        if (ref !== 'ploinky' && ref !== 'unknown') {
            observeOwner(ref, program.owner, at, row);
            updateAgentSeen(ref, at);
        }
        if (existing) {
            if (via === 'snapshot') { touchEntry(existing); reconcileSnapshot(existing, program, at); }
            return existing;
        }
        // Ploinky's disable never selects canary records (plan 4.4): a canary that keeps running after a stop of the primary
        // is expected and is not the disabled agent running again.
        if (program.owner?.canary !== true) checkRunningAgain(ref, at);
        const entry = {
            id: { pid: program.pid, start: program.start, gen: program.gen ?? 1 }, idKey, program: structuredClone(program), agent: ref, epoch: record.e, seq: record.s,
            seenAt: at, startedAt: at, processStart, exitAt: null, finalized: false, key: null, counterKey: null, fp: expected(program),
            recordEvents: false, outsideNormal: false, argRewrites: 0, r6Raised: false, cpuSeconds: null, resources: null, findingIds: new Set(), scansRequested: false, provisional: false,
        };
        live.set(idKey, entry);
        if (live.size > MAX_LIVE_PROGRAMS) {
            const oldest = live.keys().next().value;
            live.delete(oldest);
            stats.evicted += 1;
        }
        if (entry.fp.exe === 'wait' || entry.fp.script === 'wait') pending.set(idKey, entry);
        else finalize(entry, at);
        return entry;
    }

    function updateAgentSeen(ref, at) {
        const row = agents.get(ref);
        if (row && (row.lastSeen === null || at - row.lastSeen >= 60_000)) updateAgent(ref, { lastSeen: at });
    }

    function reconcileSnapshot(entry, program, at) {
        const row = agentRow(entry.agent, at);
        const before = entry.program;
        const beforeHits = entry.finalized ? rules.evaluateRecordRules(before, ctxFor(entry.agent, before, row)) : [];
        adoptPublished(entry, program, at);
        if (entry.finalized) raiseNewRecordHits(entry, row, beforeHits, at, commandChanged(before, entry.program));
        for (const which of ['exe', 'script']) {
            const fingerprint = program[which]?.fingerprint;
            if (fingerprint && JSON.stringify(fingerprint) !== JSON.stringify(entry.program[which]?.fingerprint)) {
                applyFingerprint(entry, which, fingerprint, at);
            }
        }
    }

    function stateFor(entry, row, at) {
        const program = entry.program;
        return {
            now: at,
            learningUntil: Number.isFinite(row.learningUntil) ? row.learningUntil : null,
            mode: entry.agent === 'ploinky' || entry.agent === 'unknown' ? 'strict' : row.mode,
            ownerKind: program.owner?.kind ?? 'unknown',
            nested: program.nested === true,
            origin: program.origin,
            known: knownApi(entry.agent),
            codeWritableByAgents: program.owner?.codeWritableByAgents === true,
            scriptLocation: program.script?.location,
            scriptLocationByPath: program.script?.locationByPath === true,
            scriptStatus: program.script?.status,
        };
    }

    // The program is judged when its fingerprints are in (or after the settle time): the key of the normal list is made
    // from them, and the fingerprint rules must run before the program is added to the list.
    function finalize(entry, at) {
        pending.delete(entry.idKey);
        entry.finalized = true;
        const program = entry.program;
        const row = agentRow(entry.agent, at);
        const ctx = ctxFor(entry.agent, program, row);
        entry.key = baseline.programKey(program);
        const hits = [...rules.evaluateRecordRules(program, ctx)];
        for (const which of ['exe', 'script']) {
            const sha = program[which]?.fingerprint?.sha256;
            if (sha) hits.push(...rules.evaluateFingerprintRules(program, which, sha, ctx));
        }
        const counted = judge(entry, row, at, hits);
        // Past the cap the program is counted under its executable alone, and past that under one overflow key.
        entry.counterKey = counterKeyFor(entry, counted, at);
        count(entry, 'starts', entry.startedAt);
        if (entry.recordEvents && store.eventsAllowed()) {
            store.addEvent({ at: entry.startedAt, agent: entry.agent, kind: 'start', key: entry.key, name: text(program.name, 256), pid: entry.id.pid, start: entry.id.start, gen: entry.id.gen });
        }
        // The files of the program go to the scanner, with the findings raised for it so far (a copy is kept for those).
        entry.scansRequested = true;
        requestScans(entry, at);
        if (entry.exitAt !== null) completeExit(entry);
        park(entry);
    }

    // The normal list's decision for a program, and what it raises. `hits` are the rule hits already raised for it (they are
    // listed as matched rules of the entry). Returns false when the program could not be added to the list (the cap).
    function judge(entry, row, at, hits = [], suppressKind = null) {
        const decision = baseline.decide(entry.program, stateFor(entry, row, at));
        const entryKind = decision.action === 'finding' ? decision.entry?.kind : null;
        const entryRaised = entryKind && entryKind !== suppressKind && !(R5_KINDS.has(entryKind) && exceptionsOf(row).has('R5'));
        const matched = [...hits, ...(entryRaised ? [{ rule: entryKind, severity: decision.entry.severity, title: ENTRY_TITLES[entryKind] || entryKind }] : [])];
        for (const hit of hits) raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at, entry.key, matched);
        // Known by path while the executable's fingerprint is awaited: judged again when the answer arrives (B3).
        entry.provisional = decision.provisional === true;
        let counted = true;
        if (decision.action === 'learn') {
            // A late fingerprint for an entry learned by path: the entry takes the key and the fingerprint (no second entry).
            if (decision.upgrade) { upgradeKnown(entry, decision.upgrade.key, at); counted = true; }
            else counted = addKnown(entry, at);
        } else if (decision.action === 'known') {
            if (decision.upgrade) upgradeKnown(entry, decision.upgrade.key, at);
            else touched.set(`${entry.agent}\u0000${entry.key}`, at);
        } else if (decision.upgrade) {
            // Raised or recorded, and the entry takes this program's fingerprint so that later runs are quiet (D1).
            upgradeKnown(entry, decision.upgrade.key, at);
            if (!entry.outsideNormal && entry.finalized && entry.recordEvents === false && store.eventsAllowed() && entry.counterKey !== null) {
                store.addEvent({ at: entry.startedAt, agent: entry.agent, kind: 'start', key: entry.key, name: text(entry.program.name, 256), pid: entry.id.pid, start: entry.id.start, gen: entry.id.gen });
            }
            entry.outsideNormal = true;
            entry.recordEvents = true;
            if (entryRaised) raise(entry, entryKind, decision.entry.severity, ENTRY_TITLES[entryKind] || entryKind, { reason: decision.reason }, at, entry.key, matched);
        } else {
            if (!entry.outsideNormal && entry.finalized && entry.recordEvents === false && store.eventsAllowed() && entry.counterKey !== null) {
                // Judged again after a late answer: the start that was not recorded then is recorded now.
                store.addEvent({ at: entry.startedAt, agent: entry.agent, kind: 'start', key: entry.key, name: text(entry.program.name, 256), pid: entry.id.pid, start: entry.id.start, gen: entry.id.gen });
            }
            entry.outsideNormal = true;
            entry.recordEvents = true;
            if (entryRaised) raise(entry, entryKind, decision.entry.severity, ENTRY_TITLES[entryKind] || entryKind, { reason: decision.reason }, at, entry.key, matched);
        }
        return counted;
    }

    // The late answer for the executable of a program that was judged known by path: it is judged again with it, under the
    // key the answer gives it.
    function rejudge(entry, at, which, suppressKind = null) {
        entry.provisional = false;
        entry.key = baseline.programKey(entry.program);
        const row = agentRow(entry.agent, at);
        // As in `finalize`: the fingerprint rules see the normal list as it was before this answer changes it (R7(a), R9).
        const sha = entry.program[which]?.fingerprint?.sha256;
        const hits = sha ? [...rules.evaluateFingerprintRules(entry.program, which, sha, ctxFor(entry.agent, entry.program, row))] : [];
        judge(entry, row, at, hits, suppressKind);
        if (!entry.provisional) provisional.delete(entry.idKey);
    }

    function settleChangedScript(entry, at) {
        pending.delete(entry.idKey);
        const row = agentRow(entry.agent, at);
        const decision = baseline.decide(entry.program, stateFor(entry, row, at));
        const kind = decision.action === 'finding' ? decision.entry?.kind : null;
        entry.scriptSettledKind = kind && !(R5_KINDS.has(kind) && exceptionsOf(row).has('R5')) ? kind : null;
        rejudge(entry, at, 'script');
        // A later answer may change the result, including after this process has exited.
        entry.provisional = true;
        park(entry, at);
    }

    // What a `changed` record publishes is taken over (B1). The Router's record never carries fingerprints. Within one
    // generation the executable is the same file whatever its published path (deleted, moved, a memory file: Ploinky
    // deepCheck.mjs never clears its fingerprint), so it keeps its fingerprint; after a mount change the Router sends a new
    // one, which replaces it. A script keeps its fingerprint only while its published path and status are unchanged: the
    // Router reads another script as another file and sends that file's fingerprint in its own record.
    function adoptPublished(entry, program, at) {
        const before = entry.program;
        const sameFile = (a, b) => (a?.path ?? null) === (b?.path ?? null) && Boolean(a?.pathWithheld) === Boolean(b?.pathWithheld) && (a?.status ?? null) === (b?.status ?? null);
        const file = (which) => {
            const next = { ...(program[which] || {}) };
            delete next.fingerprint;
            const kept = which === 'exe' || sameFile(before?.[which], program[which]) ? before?.[which]?.fingerprint : null;
            if (kept) next.fingerprint = kept;
            return next;
        };
        entry.program = { ...structuredClone(program), exe: file('exe'), script: file('script') };
        if (!sameFile(before?.script, program.script)) {
            entry.fp.script = expected(entry.program).script;
            if (entry.finalized && entry.scriptIdentityChanged) {
                pending.delete(entry.idKey);
                entry.scriptIdentityChanged = false;
                entry.scriptSettledKind = null;
            }
            if (entry.finalized && program.script?.status === 'found') {
                entry.scriptIdentityChanged = true;
                entry.scriptChangedAt = at;
                entry.scriptSettledKind = null;
                pending.set(entry.idKey, entry);
            }
        }
    }

    // Whether a process runs another command than before. One that cannot be compared has changed when its published part did, or
    // when Ploinky says that the process rewrote it (`rewritten`).
    function commandChanged(before, after, rewritten = false) {
        const identity = commandIdentity(after);
        if (identity !== null) return identity !== commandIdentity(before);
        return rewritten || before.cmd?.text !== after.cmd?.text;
    }

    // A rule that matched before is not raised again, unless it judges the command and the command is another one.
    function raiseNewRecordHits(entry, row, beforeHits, at, otherCommand) {
        const previous = new Map(beforeHits.map((hit) => [hit.rule, hit.severity]));
        const rank = { low: 0, medium: 1, high: 2 };
        for (const hit of rules.evaluateRecordRules(entry.program, ctxFor(entry.agent, entry.program, row))) {
            if (!previous.has(hit.rule) || rank[hit.severity] > rank[previous.get(hit.rule)] || (otherCommand && COMMAND_RULES.includes(hit.rule))) raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at);
        }
    }

    // Every file of the program that has a fingerprint, or whose script exited before it was read, is put to the scanner. What
    // that raises at once (a cached match) is announced after the commit, with the processor's own findings.
    function requestScans(entry, at) {
        if (!scans) return;
        const row = agentRow(entry.agent, at);
        for (const which of ['exe', 'script']) {
            const file = entry.program[which];
            if (!file?.fingerprint && !(which === 'script' && file?.status === 'exited-before-read')) continue;
            const outcome = scans.request({
                program: entry.program, which, agent: entry.agent, at, state: stateFor(entry, row, at), ctx: ctxFor(entry.agent, entry.program, row), findingIds: [...entry.findingIds],
            });
            for (const event of outcome?.events || []) emitted.set(event.id, event);
        }
    }

    function completeExit(entry) {
        count(entry, 'exits', entry.exitAt);
        if (entry.recordEvents && store.eventsAllowed()) {
            store.addEvent({ at: entry.exitAt, agent: entry.agent, kind: 'exit', key: entry.key, name: text(entry.program.name, 256), pid: entry.id.pid, start: entry.id.start, gen: entry.id.gen });
        }
    }

    function retire(entry, { keepProvisional = true } = {}) {
        live.delete(entry.idKey);
        pending.delete(entry.idKey);
        cpu.forget({ pid: entry.id.pid, start: entry.id.start });
        if (keepProvisional) park(entry); else provisional.delete(entry.idKey);
    }

    function checkRunningAgain(ref, at) {
        const list = stopped.get(ref);
        if (!list) return;
        const due = list.filter((item) => at >= item.dueAt);
        if (!due.length) return;
        for (const item of due) {
            // A new stop of the same finding that is followed by a new reappearance is a new event: the finding opens again.
            store.upsertFinding({
                agent: ref, rule: HEALTH_RULES.runningAgain, key: item.id, severity: 'high', title: 'Disabled agent is running again',
                facts: { findingId: item.id, stoppedAt: item.outcomeAt }, event: `${item.id}:${item.outcomeAt}`, reopen: true, at,
            });
            const finding = store.getFinding(item.id);
            if (finding?.stop && finding.stop.requestId === item.requestId) store.setFindingStop(item.id, { ...finding.stop, resumedAt: at });
        }
        const rest = list.filter((item) => !due.includes(item));
        if (rest.length) stopped.set(ref, rest); else stopped.delete(ref);
    }

    // ----- records -----

    function onHello(record, at) {
        if (record.supported === false) {
            store.setMeta('deployment', { supported: false, reason: text(record.reason) || 'unsupported deployment', at });
            return;
        }
        const deployment = store.getMeta('deployment');
        if (deployment && deployment.supported === false) store.setMeta('deployment', { supported: true, at });
        // A hello repeats on every reconnection: the finding reopens only when the set of foreign holders is another one.
        const foreign = [...new Set((Array.isArray(record.holders) ? record.holders : []).filter((holder) => typeof holder === 'string' && QUALIFIED_AGENT.test(holder) && holder !== self))].sort();
        for (const holder of foreign) {
            store.upsertFinding({
                agent: holder, rule: HEALTH_RULES.foreignHolder, key: holder, severity: 'high',
                title: 'Another agent holds the process inventory grant', facts: { holder, holders: foreign }, event: foreign.join(','), reopen: true, at,
            });
        }
        // A holder this hello no longer lists is recorded as absent: if it returns, that is a new event and its finding
        // opens again (I4). Only a hello that carries the list says who is absent.
        if (Array.isArray(record.holders)) store.markSubjectsAbsent({ rule: HEALTH_RULES.foreignHolder, present: foreign, at });
        const echo = record.policy;
        if (echo === null || echo === undefined) { onPolicyEcho({ state: 'missing' }); return; }
        if (!Number.isSafeInteger(echo.revision)) return;
        const sent = store.policySent(echo.revision);
        if (sent && samePolicyLists(sent, echo)) { onPolicyEcho({ state: 'mine', revision: echo.revision }); return; }
        const off = Array.isArray(echo.off) ? echo.off.filter((entry) => typeof entry === 'string').slice(0, 50) : [];
        store.upsertFinding({
            agent: 'unknown', rule: HEALTH_RULES.foreignPolicy, key: 'foreign', severity: 'high',
            title: 'The switch list in force is not the monitor\'s own',
            facts: { revision: echo.revision, offCount: Array.isArray(echo.off) ? echo.off.length : null, off, ours: Boolean(sent) },
            event: foreignPolicyEvent(echo.revision), reopen: true, once: true, at,
        });
        onPolicyEcho({ state: 'foreign', revision: echo.revision, policy: echo });
    }

    function onGap(record, at) {
        const scope = typeof record.scope === 'string' ? record.scope : 'all';
        // The interval of a switched-off agent is shown from the agent's own row; the "pending" and "unknown" scopes are
        // the Router's normal state for a new container. Neither is a coverage gap an administrator can act on.
        if (record.reason === 'monitoring-off' && (record.from === record.to || scope === 'pending' || scope === 'unknown')) return;
        const to = Number.isFinite(record.to) ? record.to : at;
        const from = Number.isFinite(record.from) ? record.from : null;
        store.addGap({
            epoch: record.e ?? null, seq: record.s ?? null, from,
            to, reason: text(record.reason, 64) || 'unknown', scope: text(scope, 256) || 'all',
            detail: text(record.detail, 200), recordedAt: at,
        });
        // Records were lost (not a note of a moment, not the interval of a switched-off agent): a gap settles nothing by itself,
        // but the next complete snapshot then decides a pending stop of an agent the gap covers (P2, onSnapshot).
        const lost = record.reason !== 'monitoring-off' && (from === null || to > from);
        if (lost) {
            coverage.stale.add(scope);
            if (resourcesEnabled) {
                for (const entry of live.values()) {
                    if (!entry.resources || (scope !== 'all' && scope !== entry.agent)) continue;
                    touchEntry(entry);
                    entry.resources.metrics = {};
                }
            }
            for (const [agent, items] of unsettled) {
                if (scope !== 'all' && scope !== agent) continue;
                for (const item of items) {
                    if (to < item.requestedAt) continue;
                    item.afterGap = true;
                    // The evidence belongs to this request only: it is kept on its stop record, so a rebuild of the pending
                    // list or a restart finds it again, and a superseding request starts without it.
                    const finding = store.getFinding(item.id);
                    if (typeof item.requestId === 'string' && finding?.stop?.requestId === item.requestId && finding.stop.gapAt == null) {
                        store.setFindingStop(item.id, { ...finding.stop, gapAt: at });
                    }
                }
            }
        }
    }

    function onSnapshot(record, at) {
        if (journal && collecting && collecting === journal.collecting) collecting = structuredClone(collecting);
        const programs = Array.isArray(record.programs) ? record.programs : [];
        if (!collecting || collecting.e !== record.e || collecting.asOf !== record.asOf || record.part === 1) {
            collecting = { e: record.e, asOf: record.asOf, scope: record.scope ?? null, parts: record.parts, got: new Set(), ids: new Set(), instances: new Set(), agents: new Set(), firstSeq: record.s };
        }
        collecting.got.add(record.part);
        for (const program of programs) {
            // One program that a rule cannot handle does not take the others of its snapshot with it.
            let entry = null;
            try {
                entry = seen(program, 'snapshot', record, at);
            } catch (error) {
                if (isDatabaseError(error)) throw error;
                stats.errors += 1;
                stats.lastError = String(error?.message || error).slice(0, 200);
            }
            if (entry) collecting.ids.add(entry.idKey);
            else if (program && Number.isSafeInteger(program.pid)) collecting.ids.add(`${program.pid}:${program.start}:${program.gen ?? 1}`);
            if (typeof program?.owner?.instance === 'string') collecting.instances.add(`${agentOf(program.owner)}\u0000${program.owner.instance}`);
            // A canary container of the agent is not another instance of it (D2): it never settles a stop.
            if (program?.owner && program.owner.canary !== true) collecting.agents.add(agentOf(program.owner));
        }
        if (collecting.got.size >= collecting.parts) {
            // A complete snapshot is the truth about what runs: a program it does not list has exited unseen. One that was
            // still waiting for its fingerprints is judged with what it has before it goes (I1), as the settle time would.
            for (const entry of new Set([...live.values(), ...pending.values()])) {
                if (collecting.ids.has(entry.idKey)) continue;
                if (collecting.scope && entry.agent !== collecting.scope) continue;
                if (entry.epoch === collecting.e && entry.seq >= collecting.firstSeq) continue;
                touchEntry(entry);
                if (!entry.finalized) {
                    if (entry.exitAt === null) entry.exitAt = at;
                    try {
                        finalize(entry, at);
                    } catch (error) {
                        if (isDatabaseError(error)) throw error;
                        stats.errors += 1;
                        stats.lastError = String(error?.message || error).slice(0, 200);
                    }
                } else if (entry.scriptIdentityChanged && pending.has(entry.idKey)) {
                    settleChangedScript(entry, at);
                }
                retire(entry);
            }
            if (collecting.scope) {
                coverage.agents.add(collecting.scope);
                coverage.stale.delete(collecting.scope);
            } else {
                coverage.all = true;
                coverage.stale.clear();
                // A full snapshot clears every file-coverage blocker recorded before it; the Router repeats a blocker that lasts.
                store.setMeta(FILE_COVERAGE_CLEARED_META, store.maxGapId());
            }
            // An agent that is switched off is not listed, and its processes may still run.
            const running = new Set([...live.values()].map((entry) => `${entry.id.pid}:${entry.id.start}`));
            store.forgetProcesses((agent, pid, start) => isMonitored(agent) && (!collecting.scope || collecting.scope === agent) && !running.has(`${pid}:${start}`));
            // A pending stop (P2): the instance it named is absent and no program of the agent is listed, so the agent is
            // disabled. After a gap, the first complete snapshot that still lists the same instance past the grace time
            // says it was not disabled. (A new instance was settled as such when its program was seen.)
            const snapshot = collecting;
            for (const agent of [...unsettled.keys()]) {
                if (snapshot.scope && snapshot.scope !== agent) continue;
                // The targeted instance is absent: replaced by another instance of the agent, or no program of it is left.
                const absent = (item) => item.instance !== '' && !snapshot.instances.has(`${agent}\u0000${item.instance}`);
                const replaced = settleWhere(agent, 'new-instance', at, (item) => absent(item) && snapshot.agents.has(agent));
                settleWhere(agent, 'no-programs', at, (item) => absent(item) && !snapshot.agents.has(agent));
                // The other instance runs now: that is the reappearance.
                if (replaced) checkRunningAgain(agent, at);
                settleWhere(agent, 'same-instance', at, (item) => item.afterGap === true && item.instance !== ''
                    && snapshot.instances.has(`${agent}\u0000${item.instance}`) && at >= item.requestedAt + STOP_GRACE_MS, 'not_disabled');
            }
            collecting = null;
        }
    }

    function onExited(record, at) {
        const id = record.id;
        if (!id || !Number.isSafeInteger(id.pid)) return;
        const entry = lookup(id);
        if (!entry) { stats.orphans += 1; return; }
        touchEntry(entry);
        entry.exitAt = at;
        if (entry.finalized) completeExit(entry);
        live.delete(entry.idKey);
        cpu.forget({ pid: id.pid, start: id.start });
        store.forgetProcess(entry.id.pid, entry.id.start);
        park(entry);
        checkInstanceGone(entry.agent, at);
        // A program that is still waiting for its fingerprints stays in `pending` until it settles, then is counted.
    }

    function onChanged(record, at) {
        const program = record.program;
        const id = record.id;
        if (!program || !id || !Number.isSafeInteger(id.pid)) return;
        if (record.what === 'executable') {
            // The same process runs another program now: the old generation ends, the new one is judged afresh.
            let processStart = null;
            for (const older of [...live.values(), ...pending.values()]) {
                if (older.id.pid === id.pid && older.id.start === id.start && older.id.gen !== id.gen) {
                    touchEntry(older);
                    processStart ??= older.processStart;
                    older.exitAt = at;
                    if (older.finalized) completeExit(older);
                    live.delete(older.idKey);
                }
            }
            // The same generation: the executable was deleted, moved or found to be a memory file, or the script and the
            // mount were read again (Ploinky deepCheck.mjs, detailsReader.mjs). The published facts are taken over and the
            // record rules run again (B1); a new file's fingerprint arrives in its own record.
            const same = lookup(id);
            if (same && isMonitored(same.agent)) {
                touchEntry(same);
                const row = agentRow(same.agent, at);
                const before = same.program;
                const beforeHits = same.finalized ? rules.evaluateRecordRules(before, ctxFor(same.agent, before, row)) : [];
                adoptPublished(same, program, at);
                if (same.finalized) raiseNewRecordHits(same, row, beforeHits, at, commandChanged(before, same.program));
                return;
            }
            seen(program, 'changed', record, at, processStart);
            return;
        }
        let entry = lookup(id);
        if (!entry) entry = seen(program, 'changed', record, at);
        if (!entry) return;
        touchEntry(entry);
        const row = agentRow(entry.agent, at);
        const before = entry.program;
        const beforeHits = entry.finalized ? rules.evaluateRecordRules(before, ctxFor(entry.agent, before, row)) : [];
        adoptPublished(entry, program, at);
        entry.argRewrites += Number.isFinite(record.count) ? record.count : 1;
        if (!entry.finalized) return;
        const ctx = ctxFor(entry.agent, entry.program, row);
        raiseNewRecordHits(entry, row, beforeHits, at, commandChanged(before, entry.program, record.what === 'arguments'));
        const hits = [];
        if (typeof rules.evaluateChangedRules === 'function') hits.push(...rules.evaluateChangedRules({ ...record, count: entry.argRewrites }, ctx));
        for (const hit of hits) raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at);
    }

    function onFingerprint(record, at) {
        const id = record.id;
        if (!id || !Number.isSafeInteger(id.pid) || (record.which !== 'exe' && record.which !== 'script')) return;
        const entry = lookup(id);
        if (!entry) { stats.orphans += 1; return; }
        const which = record.which;
        const fingerprint = typeof record.sha256 === 'string'
            ? { sha256: record.sha256, bytes: record.bytes ?? null }
            : { unavailable: text(record.unavailable, 64), reason: text(record.reason, 300) };
        touchEntry(entry);
        applyFingerprint(entry, which, fingerprint, at);
    }

    function applyFingerprint(entry, which, fingerprint, at) {
        if (JSON.stringify(entry.program[which]?.fingerprint) === JSON.stringify(fingerprint)) return;
        entry.program[which] = { ...(entry.program[which] || {}), fingerprint: structuredClone(fingerprint) };
        if (entry.fp[which] === 'wait') entry.fp[which] = 'done';
        if (!entry.finalized) {
            if (entry.fp.exe !== 'wait' && entry.fp.script !== 'wait') finalize(entry, at);
            return;
        }
        const rejudged = entry.provisional || (which === 'script' && entry.scriptIdentityChanged);
        const suppressKind = which === 'script' ? entry.scriptSettledKind : null;
        if (which === 'script' && entry.scriptIdentityChanged) {
            entry.scriptIdentityChanged = false;
            entry.scriptSettledKind = null;
            pending.delete(entry.idKey);
        }
        entry.deferScans = true;
        try {
            if (rejudged) rejudge(entry, at, which, suppressKind);
            if (fingerprint.sha256 && !rejudged) {
                const row = agentRow(entry.agent, at);
                for (const hit of rules.evaluateFingerprintRules(entry.program, which, fingerprint.sha256, ctxFor(entry.agent, entry.program, row))) {
                    raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at);
                }
            }
        } finally {
            entry.deferScans = false;
        }
        requestScans(entry, at);
    }

    // One finding per agent, program and metric (each metric is a rule); each process counts once, so a program that crashes and
    // starts again leaves one finding. The program is taken by its paths alone: a sample can come before the fingerprint. Gen
    // guards the live lookup but is assigned anew on a Router restart, as is the epoch that stands in for a missing boot id:
    // neither names a process. Without an age in the sample, only a process seen to start can have started after a closing.
    function observeResources(entry, sample, record, at) {
        const row = agentRow(entry.agent, at);
        const { state, hits } = evaluateResources({
            sample, sampledAt: Number.isFinite(record.sampledAt) ? record.sampledAt : at,
            epoch: record.e, alerts: settings.resourceAlerts, excluded: exceptionsOf(row), previous: entry.resources,
        });
        entry.resources = state;
        for (const hit of hits) {
            const startedAt = state.ageSeconds === null ? entry.processStart : state.sampledAt - state.ageSeconds * 1000;
            const process = { pid: entry.id.pid, start: entry.id.start, boot: state.bootId, startedAt: startedAt ?? -Infinity };
            // An earlier version stored a finding per process: that process has been reported.
            if (store.hasProcessFinding(entry.agent, hit.rule, process)) continue;
            raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at, pathKey(entry.program, baseline.programKey), undefined, process);
        }
    }

    function onUsage(record, at) {
        const samples = Array.isArray(record.samples) ? record.samples.filter((sample) => Array.isArray(sample) && live.has(`${sample[0]}:${sample[1]}:${sample[2]}`)) : [];
        if (!samples.length) return;
        cpu.add(samples, Number.isFinite(record.sampledAt) ? record.sampledAt : at);
        for (const sample of samples) {
            const entry = live.get(`${sample[0]}:${sample[1]}:${sample[2]}`);
            if (!entry) continue;
            // Most samples change only this scalar. Avoid copying all command, file and owner
            // metadata for every running program every ten seconds.
            if (Number.isFinite(sample[3])) {
                if (!journal.entries.has(entry) && !journal.cpuValues.has(entry)) journal.cpuValues.set(entry, entry.cpuSeconds);
                entry.cpuSeconds = sample[3];
            }
            if (!isMonitored(entry.agent)) continue;
            if (resourcesEnabled) {
                touchEntry(entry);
                observeResources(entry, sample, record, at);
            }
            if (!entry.finalized || !entry.outsideNormal || entry.r6Raised) continue;
            if (!cpu.busy({ pid: sample[0], start: sample[1] })) continue;
            touchEntry(entry);
            const row = agentRow(entry.agent, at);
            const ctx = ctxFor(entry.agent, entry.program, row);
            const facts = { cpuSeconds: sample[3], windowSeconds: 300 };
            const hits = typeof rules.evaluateCpuRule === 'function' ? rules.evaluateCpuRule(entry.program, ctx, facts) : (ctx.r6Enabled && !ctx.exceptions.has('R6') ? [{ rule: 'R6', severity: 'high', title: 'Sustained high CPU use', facts }] : []);
            for (const hit of hits) raise(entry, hit.rule, hit.severity, hit.title, hit.facts, at);
            if (hits.length) entry.r6Raised = true;
        }
    }

    function applyRecord(record, meta) {
        const at = Number.isFinite(record.at) ? record.at : now();
        const numbered = Number.isSafeInteger(record.s) && typeof record.e === 'string';
        if (!meta?.unnumbered && numbered && cursor && cursor.epoch === record.e && record.s <= cursor.seq) { stats.duplicates += 1; return; }
        stats.records += 1;
        lastRecordAt = Math.max(lastRecordAt, at);
        if (unsettled.size) expireStops(at);
        try {
            switch (record.t) {
                case 'hello': onHello(record, at); break;
                case 'gap': onGap(record, at); break;
                case 'snapshot': onSnapshot(record, at); break;
                case 'started': seen(record.program, 'started', record, at); break;
                case 'exited': onExited(record, at); break;
                case 'changed': onChanged(record, at); break;
                case 'fingerprint': onFingerprint(record, at); break;
                case 'usage': onUsage(record, at); break;
                default: break;
            }
            behavior?.observe(record, { unnumbered: meta?.unnumbered, policyMatches: samePolicyLists });
        } finally {
            // The first hello of a connection carries a position, not a sequence number, and an unsupported hello carries
            // none. A record that a rule could not handle is skipped for good: it would fail the same way again.
            if (numbered && !(meta?.unnumbered && record.t === 'hello')) {
                cursor = { epoch: record.e, seq: record.s };
                cursorDirty = true;
            }
        }
    }

    // ----- public -----

    function processBatch(items) {
        beginMemory();
        try {
            store.transaction(() => {
                for (const item of items) {
                    try {
                        applyRecord(item.record, item);
                    } catch (error) {
                        if (isDatabaseError(error)) throw error;
                        stats.errors += 1;
                        stats.lastError = String(error?.message || error).slice(0, 200);
                    }
                }
                flushCounters();
                if (cursorDirty) { store.setCursor(cursor); cursorDirty = false; }
            });
        } catch (error) {
            rollbackMemory();
            throw error;
        }
        commitMemory();
        announce();
        const clock = Math.max(lastRecordAt, now());
        if (clock - lastLimitCheck >= checkEveryMs) maintain(clock, { fitProfiles: false });
    }

    // Programs whose fingerprints did not arrive are judged with what they have.
    function tick(at = now()) {
        const due = [];
        for (const entry of pending.values()) if (at - (entry.finalized ? entry.scriptChangedAt : entry.seenAt) >= settleMs) due.push(entry);
        if (!due.length) return 0;
        beginMemory();
        try {
            store.transaction(() => {
                for (const entry of due) {
                    try {
                        if (pending.has(entry.idKey)) {
                            touchEntry(entry);
                            if (!entry.finalized) finalize(entry, at);
                            else settleChangedScript(entry, at);
                        }
                    } catch (error) { if (isDatabaseError(error)) throw error; stats.errors += 1; }
                }
                flushCounters();
            });
        } catch (error) {
            rollbackMemory();
            throw error;
        }
        commitMemory();
        announce();
        return due.length;
    }

    // Storage limit, then (when asked) retention.
    function maintain(at = now(), { retain = false, fitProfiles = true } = {}) {
        lastLimitCheck = at;
        const result = {};
        behavior?.maintain(now(), { fitProfiles });
        if (retain) result.removed = store.retain(settings.retention, at);
        const trimmedBefore = store.storageInfo.trimmed;
        const usage = store.enforceLimit();
        result.storage = usage;
        // Retention and the storage limit remove counter rows: the keys still in use are read again.
        if (retain || store.storageInfo.trimmed !== trimmedBefore) loadCounterKeys();
        if (usage.transition === 'nearly-full') {
            store.transaction(() => {
                // The store tells a real crossing from a restart that finds the storage still full.
                store.upsertFinding({
                    agent: self, rule: HEALTH_RULES.storage, key: 'storage', severity: 'high', title: 'Monitor storage nearly full',
                    facts: { liveBytes: usage.liveBytes, limitBytes: usage.limitBytes }, event: `crossing:${at}`, reopen: true, at,
                });
                store.addGap({ from: at, to: at, reason: 'degraded', scope: 'all', detail: 'coverage degraded: storage full', recordedAt: at });
            });
        }
        return result;
    }

    function agentSwitchedOff(ref) {
        for (const entry of [...live.values(), ...pending.values(), ...provisional.values()]) if (entry.agent === ref) retire(entry, { keepProvisional: false });
        // Its programs are gone from the table while they may still run: only a complete snapshot restores the view.
        coverage.stale.add(ref);
    }

    // Switched back on: a snapshot taken while it was off did not list the agent, so the view stays stale until the next one.
    function agentSwitchedOn(ref) {
        coverage.stale.add(ref);
    }

    function resetResources(keys, agent = null) {
        if (!keys.length) return;
        for (const entry of live.values()) {
            if (!entry.resources || (agent && agent !== entry.agent)) continue;
            touchEntry(entry);
            for (const key of keys) delete entry.resources.metrics[key];
        }
    }

    function setSettings(next) {
        resetResources(METRIC_KEYS.filter(key => JSON.stringify(next.resourceAlerts[key]) !== JSON.stringify(settings.resourceAlerts[key])));
        resourcesEnabled = METRIC_KEYS.some(key => next.resourceAlerts[key].enabled);
        settings = next;
        knownBad = new Set(next.knownBad);
    }

    loadState();

    return {
        behavior,
        processBatch,
        tick,
        maintain,
        loadState,
        reloadState: loadState,
        refreshStops,
        stopTargetAbsent,
        agentSwitchedOff,
        agentSwitchedOn,
        setSettings,
        resourceCoverage: diskUnsupported => summarizeCoverage(settings.resourceAlerts, live.values(),
            entry => exceptionsOf(agents.get(entry.agent) || virtualAgent(entry.agent)), now(), diskUnsupported),
        get settings() { return settings; },
        get cursor() { return cursor; },
        get lastRecordAt() { return lastRecordAt; },
        agents: {
            get: (ref) => agents.get(ref) || null,
            ensure: (ref, at = now()) => ensureRow(ref, at),
            update: updateAgent,
            list: () => [...agents.values()],
            isMonitored,
        },
        known: {
            api: knownApi,
            remove(agent, key) {
                const removed = store.removeKnown(agent, key);
                unindexKnown(agent, key);
                return removed;
            },
            count: (agent) => known.get(agent)?.byKey.size ?? 0,
            // An administrator's `learn` (lib/ops/findings.mjs): writes the entry of a program under the key the caller checked,
            // inside the caller's transaction. The in-memory index follows only after that commits (`index`), so a rolled-back
            // action leaves it as the database is.
            store(agent, key, program, at) {
                const alreadyKnown = Boolean(known.get(agent)?.byKey.has(key) || store.getKnown(agent, key));
                if (!alreadyKnown && store.countKnown(agent) >= limits.maxKnownProgramsPerAgent) {
                    throw fail('normal_list_full', 'The normal list of this agent is full.');
                }
                store.insertKnown(knownRow({ agent, key, program }, at));
                return { alreadyKnown };
            },
            index(agent, key) {
                const entry = store.getKnown(agent, key);
                if (entry && !indexOf(agent).byKey.has(key)) indexKnown(entry);
            },
        },
        // The keys the running processes are judged under, as a lookup `(agent, pid, start) => [key]` over one pass of the table.
        liveKeyLookup() {
            const keys = new Map();
            for (const group of [live, provisional]) {
                for (const entry of group.values()) {
                    if (!entry.key) continue;
                    const id = `${entry.agent}\u0000${entry.id.pid}:${entry.id.start}`;
                    if (keys.has(id)) keys.get(id).push(entry.key); else keys.set(id, [entry.key]);
                }
            }
            return (agent, pid, start) => keys.get(`${agent}\u0000${pid}:${start}`) || [];
        },
        status: () => ({ ...stats, live: live.size, pending: pending.size, knownTotal: [...known.values()].reduce((sum, index) => sum + index.byKey.size, 0) }),
    };
}
