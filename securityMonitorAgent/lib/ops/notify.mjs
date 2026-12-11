// E-mail alerts are deferred (owner decision 2026-12-11): these operations are not registered (lib/ops/index.mjs does not
// import this file) and the notifier is not started, so nothing here is active. The module stays, with its tests, for a later re-enable.
// Ops for the notifier (plan 4.5). They run inside core, the only process that opens the database. Handler signature is
// the contract's `(args, ctx)`. What a handler needs from ctx:
//   ctx.store.db          the node:sqlite DatabaseSync, with ctx.store.transaction (or ctx.notifyRepo, a ready repository,
//                         which wins)
//   ctx.getSettings()     stored settings, sync or async; the notifier reads `email.recipients` (and optionally
//                         `email.enabled`, `email.summaryHourUtc`)
//   ctx.notifyFindings    the findings source over the store (listNewFindings, listHighFindings, getFinding, listOffAgents,
//                         listGaps, setEmailState); see lib/notifier/notifier.mjs
// Authorisation is core's: the `notify_*` ops serve only the notifier process (an internal actor, never a user) and
// `security_monitor_notify_status` is an admin tool. INTERNAL_NOTIFY_OPS lists the first group for that check.

import { fail } from '../errors.mjs';
import { DELIVERY_ID_PATTERN, KIND, LIMITS, STATE } from '../notifier/constants.mjs';
import { SOURCE_OPS } from '../notifier/ipcSource.mjs';
import { ENTRY_KEYS } from '../notifier/outbox.mjs';
import { SETTINGS_OP } from '../notifier/process.mjs';
import { createSqlRepo, REPO_OPS } from '../notifier/repos.mjs';


const repos = new WeakMap();

export function notifyRepo(ctx) {
    if (ctx?.notifyRepo) return ctx.notifyRepo;
    const db = ctx?.store?.db ?? ctx?.db;
    if (!db) throw fail('not_ready', 'database not available');
    if (!repos.has(db)) repos.set(db, createSqlRepo(db, { transaction: ctx?.store?.transaction ?? null }));
    return repos.get(db);
}

const isText = (value, max) => typeof value === 'string' && value.length <= max;

function checkEntry(entry) {
    const bad = (what) => fail('bad_request', `outbox entry: ${what}`);
    if (!entry || typeof entry !== 'object') throw bad('missing');
    for (const key of Object.keys(entry)) if (!ENTRY_KEYS.includes(key)) throw bad(`unknown field ${key}`);
    if (!DELIVERY_ID_PATTERN.test(String(entry.deliveryId))) throw bad('delivery id');
    if (entry.kind !== KIND.ALERT && entry.kind !== KIND.SUMMARY) throw bad('kind');
    if (!Object.values(STATE).includes(entry.state)) throw bad('state');
    if (!Array.isArray(entry.recipients) || entry.recipients.length < 1 || entry.recipients.length > LIMITS.recipients) throw bad('recipients');
    if (!isText(entry.subject, LIMITS.subject) || !isText(entry.body, LIMITS.body)) throw bad('text');
    if (!Array.isArray(entry.findingIds) || entry.findingIds.length > 1000) throw bad('finding ids');
    return entry;
}

function checkPatch(patch) {
    if (!patch || typeof patch !== 'object') throw fail('bad_request', 'patch missing');
    if ('state' in patch && !Object.values(STATE).includes(patch.state)) throw fail('bad_request', 'state');
    if ('subject' in patch || 'body' in patch) throw fail('bad_request', 'an entry text never changes after it is stored');
    return patch;
}

function checkSeen(record) {
    if (!record || typeof record.findingId !== 'string' || !record.findingId || record.findingId.length > 128
        || typeof record.disposition !== 'string' || !Number.isFinite(record.at)) throw fail('bad_request', 'finding record');
    return record;
}

// `keepSeen`: the identities of the open High findings, whose records must stay. `pruneSeen: false` leaves every record.
function checkPrune(args) {
    const keep = args?.keepSeen;
    if (keep !== undefined && (!Array.isArray(keep) || keep.length > 10_000 || !keep.every((id) => isText(id, 128)))) throw fail('bad_request', 'keepSeen must be a list of finding identities');
    return { before: Number(args?.before) || 0, ...(keep === undefined ? {} : { keepSeen: keep }), ...(args?.pruneSeen === false ? { pruneSeen: false } : {}) };
}

const source = (ctx) => {
    if (!ctx?.notifyFindings) throw fail('not_ready', 'findings source not available');
    return ctx.notifyFindings;
};

export const INTERNAL_NOTIFY_OPS = Object.freeze([...Object.values(REPO_OPS), ...Object.values(SOURCE_OPS), SETTINGS_OP]);

export async function readNotifierHealth(ctx) {
    return (await notifyRepo(ctx).kvGet('health')) ?? null;
}

const publicEntry = (entry) => ({
    deliveryId: entry.deliveryId, kind: entry.kind, state: entry.state, agent: entry.agent, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    nextAttemptAt: entry.nextAttemptAt, deferredUntil: entry.deferredUntil, attempts: entry.attempts, subject: entry.subject, recipients: entry.recipients,
    results: entry.results, findingIds: entry.findingIds.slice(0, 50), note: entry.note, hasUncertain: entry.hasUncertain, finalAt: entry.finalAt,
});

// Every handler is async, so a refusal is always a rejected promise (core turns it into an `ok: false` answer).
const handlers = {
    [REPO_OPS.insertEntry]: (args, ctx) => notifyRepo(ctx).insertEntry(checkEntry(args?.entry), args?.seen ? checkSeen(args.seen) : null),
    [REPO_OPS.getEntry]: (args, ctx) => notifyRepo(ctx).getEntry(String(args?.deliveryId ?? '')),
    [REPO_OPS.updateEntry]: (args, ctx) => notifyRepo(ctx).updateEntry(String(args?.deliveryId ?? ''), checkPatch(args?.patch)),
    [REPO_OPS.listEntries]: (args, ctx) => notifyRepo(ctx).listEntries({
        states: Array.isArray(args?.states) ? args.states.filter((state) => Object.values(STATE).includes(state)) : undefined,
        kind: args?.kind === KIND.ALERT || args?.kind === KIND.SUMMARY ? args.kind : undefined,
        agent: typeof args?.agent === 'string' ? args.agent : undefined,
        limit: args?.limit,
        newestFirst: args?.newestFirst === true,
    }),
    [REPO_OPS.markSeen]: (args, ctx) => notifyRepo(ctx).markSeen(checkSeen(args?.record)),
    [REPO_OPS.getSeen]: (args, ctx) => notifyRepo(ctx).getSeen(Array.isArray(args?.ids) ? args.ids.filter((id) => typeof id === 'string').slice(0, 1000) : []),
    [REPO_OPS.kvGet]: (args, ctx) => notifyRepo(ctx).kvGet(String(args?.key ?? '')),
    [REPO_OPS.kvSet]: async (args, ctx) => { await notifyRepo(ctx).kvSet(String(args?.key ?? ''), args?.value ?? null); return { ok: true }; },
    [REPO_OPS.prune]: (args, ctx) => notifyRepo(ctx).prune(checkPrune(args)),

    [SETTINGS_OP]: async (_args, ctx) => {
        if (typeof ctx?.getSettings !== 'function') throw fail('not_ready', 'settings not available');
        return (await ctx.getSettings()) ?? {};
    },
    [SOURCE_OPS.listNewFindings]: (args, ctx) => source(ctx).listNewFindings({ since: Number(args?.since) || 0 }),
    [SOURCE_OPS.listHighFindings]: async (_args, ctx) => (await source(ctx).listHighFindings?.()) ?? [],
    [SOURCE_OPS.getFinding]: (args, ctx) => source(ctx).getFinding(String(args?.id ?? '')),
    [SOURCE_OPS.listOffAgents]: (_args, ctx) => source(ctx).listOffAgents(),
    [SOURCE_OPS.listGaps]: (args, ctx) => source(ctx).listGaps({ from: Number(args?.from) || 0, to: Number(args?.to) || 0 }),
    [SOURCE_OPS.setEmailState]: async (args, ctx) => {
        if (typeof args?.findingId !== 'string' || !args.findingId || !args.status || typeof args.status !== 'object') throw fail('bad_request', 'finding id and status required');
        await source(ctx).setEmailState(args.findingId, args.status);
        return { ok: true };
    },

    // Admin tool: the banner flags and the newest outbox rows (no message text) for the page.
    security_monitor_notify_status: async (args, ctx) => {
        const repo = notifyRepo(ctx);
        const limit = Math.max(1, Math.min(200, Math.floor(Number(args?.limit) || 50)));
        const entries = await repo.listEntries({ newestFirst: true, limit });
        return { health: (await repo.kvGet('health')) ?? null, entries: entries.map(publicEntry) };
    },
};

export const notifyOps = Object.freeze(Object.fromEntries(Object.entries(handlers)
    .map(([name, handler]) => [name, async (args, ctx) => handler(args, ctx)])));

export default notifyOps;
