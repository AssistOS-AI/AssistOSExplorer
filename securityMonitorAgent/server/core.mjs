#!/usr/bin/env node
import { createBehaviorOpinion } from '../lib/behavior/opinion.mjs';
// The core process: the only one that opens the database. It runs the stream client, the processor, the maintenance
// timers and the IPC server through which the tool scripts and the scanner reach it. E-mail alerts are deferred (owner
// decision 2026-12-11): the core builds no notifier context and reads no notifier health.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { assertAdministrator, identityOf } from '../lib/admin.mjs';
import { createAchillesAdapters } from '../lib/robotOpinion.mjs';
import { aiTarget } from '../lib/aiTarget.mjs';
import { createAiOpinion } from '../lib/aiOpinion.mjs';
import { fail } from '../lib/errors.mjs';
import { IPC_ADMIN_SECRET_ENV, IPC_INTERNAL_SECRET_ENV, IPC_SOCKET_ENV, startIpcServer } from '../lib/ipc.mjs';
import { PHASE_MIGRATIONS } from '../lib/migrations.mjs';
import { SCAN_ENTRY_KINDS, scansFor } from '../lib/scanner/coordinator.mjs';
import { OPS, accessOf } from '../lib/ops/index.mjs';
import { createProcessor, foreignPolicyEvent } from '../lib/processor.mjs';
import { diskMetrics } from '../lib/resourceAlerts.mjs';
import { LIMITS, MS_HOUR, databasePath, selfAgent } from '../lib/settings.mjs';
import { openStore, parseFindingId } from '../lib/store.mjs';
import { createStreamClient } from '../lib/streamClient.mjs';

const log = (message) => console.error(`[security-monitor] ${message}`);

// At most this many findings wait for an opinion; the rest can be asked for by hand (`security_monitor_ai_opinion_request`).
const AI_QUEUE_LIMIT = 100;
const automaticOpinionEligible = (finding) => finding && finding.rule !== 'behavior-anomaly' && !SCAN_ENTRY_KINDS.includes(finding.rule)
    && !(finding.rule === 'program-unverifiable' && finding.facts?.reason === 'known-path-fingerprint-unavailable');
const AI_ACTOR = Object.freeze({ kind: 'internal', name: 'ai' });
// Operations that never touch what the processor keeps in memory: a failure in them does not call for a rebuild of it.
const leavesProcessorAlone = (op) => ['security_monitor_ai_models_list', 'security_monitor_ai_opinion_request'].includes(op);

function auditIdentity(actor) {
    if (actor?.kind === 'internal') return { id: `internal:${String(actor.name || '').slice(0, 64)}`, name: String(actor.name || '').slice(0, 64) };
    return identityOf(actor);
}

export async function startCore({
    env = process.env,
    now = () => Date.now(),
    fetchImpl = fetch,
    signImpl = null,
    rules = null,
    baseline = null,
    socketPath = env[IPC_SOCKET_ENV],
    // The two caller classes of the socket (lib/ipc.mjs): the tools' secret and the scanner's secret.
    adminSecret = env[IPC_ADMIN_SECRET_ENV],
    internalSecret = env[IPC_INTERNAL_SECRET_ENV],
    // Tests only (never read from the environment): one secret, which is the internal one.
    secret = undefined,
    limits = LIMITS,
    settleMs,
    backoff,
    streamOptions = {},
    startStream = true,
    timers = true,
    migrations = [],
    extraOps = {},
    // Options of the scanner's coordinator (tests: root, evidenceLimitBytes, options, onFindings; see lib/scanner/coordinator.mjs).
    scanOptions = {},
    // The test adapters exercise the same queue and budget without a robot account.
    aiAdapters = null,
    behaviorRelease = { alerts: false, ai: false },
} = {}) {
    const ruleModule = rules || await import('../lib/rules.mjs');
    const baselineModule = baseline || await import('../lib/baseline.mjs');
    const store = openStore({ path: databasePath(env), now, limits, migrations: [...PHASE_MIGRATIONS, ...migrations] });
    let client = null;
    let stopping = false;
    const startedAt = now();
    const aiPending = new Map();
    const manualRequests = new Map();
    let aiRun = null;
    let aiCurrent = null;
    let behaviorOpinion = null;
    // Opinions that were not queued because too many were waiting (since the core started); the page says so.
    let aiDropped = 0;
    let aiAbort = new AbortController();
    function targetChanged() {
        aiPending.clear();
        aiAbort.abort();
        aiAbort = new AbortController();
    }
    const adapters = aiAdapters || createAchillesAdapters({ env });
    const budgetStore = { tryReserve: (day, limit) => store.tryReserveAiCall(day, limit) };
    // Each request keeps the cancellation signal and budget of its own selection.
    const makeAi = (signal) => createAiOpinion({
        ...adapters, signal: signal ? AbortSignal.any([aiAbort.signal, signal]) : aiAbort.signal,
        budgetStore, dailyBudget: processor.settings.ai.dailyBudget, now,
    });
    // One coordinator for the processor's hook and the scanner ops, with the options of this process, before anything can ask for it.
    const scans = scansFor(store, {
        env, now, self: selfAgent(env), getRetentionDays: () => processor.settings.retention.evidenceDays,
        // Scans that were queued before a restart are judged against the normal list as it is now.
        knownFor: (agent) => processor.known.api(agent), ...scanOptions,
        onFindings: (events) => { scanOptions.onFindings?.(events); scheduleOpinions(events); },
    });
    const processor = createProcessor({
        scans, behaviorRelease,
        onBehaviorInvalidated: (agent) => {
            for (const [id, event] of aiPending) if (event.rule === 'behavior-anomaly' && event.agent === agent) aiPending.delete(id);
            behaviorOpinion?.cancel(agent);
        },
        store, rules: ruleModule, baseline: baselineModule, self: selfAgent(env), now, limits, ...(settleMs === undefined ? {} : { settleMs }),
        // The Router lost the list, or one that is not ours is in force: say ours again. A Router without a list restarted and
        // accepts any revision: the floor starts over (a foreign revision that left no room is forgotten with it).
        // While a foreign list whose revision leaves no room is in force, its hellos cause no new publish (and so no new
        // revision); the stream client says when to publish again (a different list, or none).
        onPolicyEcho: ({ state, revision }) => {
            if (state === 'missing') store.resetPolicyFloor();
            if (client?.noteEcho({ state, revision })) client.publishPolicy().catch(() => {});
        },
        // After a commit, never inside the record path.
        onFindings: (events) => scheduleOpinions(events),
    });
    client = createStreamClient({
        env, fetchImpl, signImpl, now, backoff,
        getPolicy: () => ({ off: store.offAgents(), scanPrivateHome: store.privateHomeAgents(), diskMetrics: diskMetrics(processor.settings.resourceAlerts) }),
        policyLog: { floor: () => store.policyFloor(), raise: (revision) => store.raisePolicyFloor(revision), record: (entry) => store.recordPolicySent(entry), lookup: (revision) => store.policySent(revision) },
        getCursor: () => processor.cursor,
        handleBatch: (items) => processor.processBatch(items),
        onForeignPolicy: ({ policy }) => {
            store.upsertFinding({
                agent: 'unknown', rule: 'foreign-policy', key: 'foreign', severity: 'high', title: 'The switch list in force is not the monitor\'s own',
                facts: { revision: policy.revision, offCount: Array.isArray(policy.off) ? policy.off.length : null, source: 'stale-revision' },
                // The same occurrence as the hello that reports this list (lib/processor.mjs).
                event: foreignPolicyEvent(policy.revision), reopen: true, once: true, at: now(),
            });
        },
        ...streamOptions,
    });

    async function publishPolicy() {
        try {
            const sent = await client.publishPolicy();
            if (sent.diskUnsupported) return { state: 'pending', revision: sent.revision, error: 'disk_metrics_unavailable' };
            return { state: 'sent', revision: sent.revision };
        } catch (error) {
            return { state: 'pending', error: error?.code || 'error' };
        }
    }
    const policyState = () => {
        const status = client.status().policy;
        return { state: status.error ? 'error' : status.ackedAt ? 'sent' : 'pending', revision: status.revision, error: status.error };
    };

    // ----- the AI second opinion (plan 4.3): outside the record path, one finding at a time -----

    // What the AI input reads besides the stored finding: the context kept when the finding was first raised.
    const aiInput = (finding) => ({ ...finding, parents: finding.context?.parents, cpuSeconds: finding.context?.cpuSeconds, matchedRules: finding.context?.matchedRules });
    const getFinding = (id) => {
        const finding = store.getFinding(id);
        return finding ? aiInput(finding) : null;
    };
    // Raise only, and never on a row that is gone: the opinion was asked for a while ago.
    const saveFinding = (finding) => store.transaction(() => {
        store.raiseFindingSeverity(finding.id, finding.severity);
        store.setFindingField(finding.id, 'ai', finding.ai ?? null);
    });

    behaviorOpinion = createBehaviorOpinion({
        store, processor, now, getTarget: () => aiTarget(processor.settings.ai), makeAi,
        pending: id => aiPending.has(id) || aiCurrent === id || manualRequests.has(id),
        audit: (actor, action, detail) => {
            const by = auditIdentity(actor);
            store.addAudit({ at: now(), actorId: by.id, actorName: by.name, action, subject: String(detail.id), detail: {} });
        },
    });
    async function opineOne(id) {
        if (store.getFinding(id)?.rule === 'behavior-anomaly') {
            if (behaviorRelease.ai === true) await behaviorOpinion.request(id, { automatic: true });
            return;
        }
        const target = aiTarget(processor.settings.ai);
        if (!target || stopping) return;
        const finding = getFinding(id);
        // A finding that is High has nothing an opinion could raise: it costs no call.
        if (!automaticOpinionEligible(finding) || finding.severity === 'high') return;
        const ai = makeAi();
        const opinion = await ai.opine(finding, target);
        if (stopping || ai.signal.aborted) return;
        const updated = ai.applyOpinion(finding, opinion, { at: now() });
        // The save and its audit row are one transaction; the row is audited only if this save is what raised the severity (a
        // rule may have raised it to the same level while the model was thinking).
        store.transaction(() => {
            const before = store.getFinding(id)?.severity;
            saveFinding(updated);
            const after = store.getFinding(id)?.severity;
            if (before && after && before !== after) {
                store.addAudit({ at: now(), actorId: `internal:${AI_ACTOR.name}`, actorName: AI_ACTOR.name, action: 'finding.ai_raise', subject: String(id), detail: { agent: finding.agent, rule: finding.rule, from: before, to: after } });
            }
        });
    }

    function pump() {
        if (aiRun || stopping) return;
        aiRun = (async () => {
            while (aiPending.size && !stopping) {
                const id = [...aiPending.keys()].find(key => aiPending.get(key).rule !== 'behavior-anomaly') ?? aiPending.keys().next().value;
                aiPending.delete(id);
                aiCurrent = id;
                try { await opineOne(id); } catch (error) { log(`AI opinion failed: ${error?.code || error?.name || 'error'}`); } finally { aiCurrent = null; }
            }
        })().finally(() => {
            aiRun = null;
            if (aiPending.size && !stopping) pump();
        });
    }

    // A finding that is new or whose severity went up and is still below High (plan 4.3: only unclear findings), and only
    // when a model is selected. A repeat that changes nothing never gets here, and a High finding never costs a call.
    // Findings are queued once each, and the queue is bounded; what does not fit is counted.
    function scheduleOpinions(events) {
        if (stopping || !processor.settings.ai.model) return;
        for (const event of events) {
            if (event.rule === 'behavior-anomaly') {
                if (behaviorRelease.ai !== true || !event.opinionEligible || aiPending.has(event.id)
                    || [...aiPending.values()].some(item => item.rule === 'behavior-anomaly')
                    || aiPending.size >= AI_QUEUE_LIMIT || !behaviorOpinion.eligible(event.id, true)) continue;
                aiPending.set(event.id, event);
                continue;
            }
            if (!(event.created || event.raised) || aiPending.has(event.id)) continue;
            const finding = store.getFinding(event.id);
            if (!automaticOpinionEligible(finding) || (finding.severity !== 'medium' && finding.severity !== 'low')) continue;
            if (aiPending.size >= AI_QUEUE_LIMIT) {
                const behaviorId = [...aiPending.keys()].find(key => aiPending.get(key).rule === 'behavior-anomaly');
                if (behaviorId !== undefined) aiPending.delete(behaviorId);
                else { aiDropped += 1; continue; }
            }
            aiPending.set(event.id, event);
        }
        pump();
    }

    const ops = { ...OPS, ...extraOps };
    async function dispatch({ op, args, actor }) {
        const handler = Object.hasOwn(ops, op) ? ops[op] : null;
        if (!handler) throw fail('unknown_operation', 'The operation is not known.');
        if (accessOf(op) === 'admin') assertAdministrator(actor);
        else if (actor?.kind !== 'internal' || typeof actor.name !== 'string' || !actor.name) throw fail('access_denied', 'Access denied.');
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('bad_request', 'The arguments must be an object.');
        const ctx = {
            store, processor, scans, actor, now, startedAt,
            identity: auditIdentity,
            audit: (who, action, details = {}) => {
                const { subject = null, ...rest } = details;
                const by = auditIdentity(who);
                store.addAudit({ at: now(), actorId: by.id, actorName: by.name, action, subject, detail: rest });
            },
            stream: () => client.status(),
            publishPolicy,
            policyState,
            // What the AI operations (lib/ops/ai.mjs) ask of the context.
            ai: makeAi(),
            getFinding,
            saveFinding,
            getAiTarget: () => aiTarget(processor.settings.ai),
            behaviorOpinionRequest: behaviorRelease.ai === true ? (id) => behaviorOpinion.request(id, { actor }) : null,
            targetChanged,
            aiStats: () => ({ dropped: aiDropped }),
        };
        const manualId = op === 'security_monitor_ai_opinion_request' && typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 15
            ? String(parseFindingId(args.id)) : null;
        if (manualId) manualRequests.set(manualId, (manualRequests.get(manualId) || 0) + 1);
        try {
            return await handler(args, ctx);
        } catch (error) {
            // A failed write leaves the in-memory copies ahead of the database: rebuild them.
            if (!leavesProcessorAlone(op) && (!error?.code || String(error.code).startsWith('ERR_SQLITE'))) processor.reloadState();
            throw error;
        } finally {
            if (manualId) {
                const remaining = manualRequests.get(manualId) - 1;
                if (remaining) manualRequests.set(manualId, remaining);
                else manualRequests.delete(manualId);
            }
        }
    }

    // Over the socket the class of the caller comes from the secret it holds: the administrator secret reaches only the tools
    // (and dispatch still checks the administrator), the internal secret only the internal operations.
    const secrets = {};
    if (adminSecret) secrets.admin = adminSecret;
    if (internalSecret || secret) secrets.internal = internalSecret || secret;
    const socketDispatch = (request) => {
        if (request.access !== accessOf(request.op)) throw fail('access_denied', 'Access denied.');
        return dispatch(request);
    };

    await scans.start();
    const ipc = socketPath && Object.keys(secrets).length ? await startIpcServer({ path: socketPath, secrets, dispatch: socketDispatch }) : null;
    const handles = [];
    if (timers) {
        const every = (ms, work) => {
            const handle = setInterval(() => { try { work(); } catch (error) { log(`maintenance failed: ${error?.message || error}`); } }, ms);
            handle.unref?.();
            handles.push(handle);
        };
        every(1000, () => processor.tick(now()));
        every(60_000, () => processor.maintain(now()));
        every(MS_HOUR, () => processor.maintain(now(), { retain: true }));
        every(MS_HOUR, () => { scans.maintain(now()).catch((error) => log(`scanner maintenance failed: ${error?.message || error}`)); });
        try { processor.maintain(now(), { retain: true }); } catch (error) { log(`retention failed: ${error?.message || error}`); }
    }
    if (startStream) client.start();
    return {
        store, processor, client, ipc, dispatch, scans,
        // Resolves when no opinion is being worked on and none is waiting (tests wait on it).
        async aiIdle() {
            while (aiRun || aiPending.size) await (aiRun ?? new Promise((resolve) => setImmediate(resolve)));
        },
        async stop() {
            stopping = true;
            aiPending.clear();
            aiAbort.abort();
            for (const handle of handles) clearInterval(handle);
            await client.stop();
            await ipc?.close();
            // A call to the model that is still running has been aborted; nothing of it is written after this point.
            await aiRun?.catch(() => {});
            store.close();
        },
    };
}

async function main() {
    process.umask(0o077);
    const core = await startCore({});
    let stopping = false;
    const stop = async () => {
        if (stopping) return;
        stopping = true;
        try { await core.stop(); } catch (error) { log(`shutdown failed: ${error?.message || error}`); process.exitCode = 1; }
        process.exit(process.exitCode ?? 0);
    };
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });
    log(`core started (${path.basename(core.store.path)}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        log(`core failed: ${error?.message || error}`);
        process.exitCode = 1;
    });
}
