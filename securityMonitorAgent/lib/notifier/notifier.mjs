import { randomBytes } from 'node:crypto';
import { backoffDelayMs, DEFAULTS, GAVE_UP_NOTE, IMMEDIATE_RULES, KIND, STATE } from './constants.mjs';
import { validateSendInput } from './csvMailClient.mjs';
import { buildAlert, buildSummary, makeDeliveryId, summaryKey } from './format.mjs';
import { computeHealth } from './health.mjs';
import { emailStateOf, emailStatusOf, finalStateOf, mayHaveBeenSent, newEntry, recipientsToSend } from './outbox.mjs';
import { findingIdOf, findingIdentity, isoDay, normalizeSettings, toMs } from './util.mjs';

// The notifier (plan 4.5, D5 to D7). It knows nothing about the database or the network. Collaborators, all injected:
//   findingsSource  { listNewFindings({ since }), listHighFindings?(), getFinding(id), listOffAgents(), listGaps({ from, to }),
//                     setEmailState(findingId, status) }   since/from/to are epoch milliseconds, `since` inclusive.
//                     A finding's stamp is `notifyAt ?? firstAt`; the source reports a finding again when its severity
//                     is raised to High (set notifyAt then), so the AI raising a rating can still trigger an alert.
//   csvMail         { send(input), status(input) }   see csvMailClient.mjs
//   repo            the outbox repository (repos.mjs)
//   getSettings()   stored settings; the notifier reads email.recipients (and optionally email.enabled, email.summaryHourUtc)
//   clock           { now() }  epoch milliseconds
// Every pass is `tick()`; `run()` repeats it. Nothing is kept only in memory that a restart could lose: the outbox, the
// per-finding records, the hold (derived from the newest alert entry) and the cursors are stored through `repo`.

const stampOf = (finding) => toMs(finding?.notifyAt) ?? toMs(finding?.firstAt) ?? 0;

export function createNotifier({ findingsSource, csvMail, repo, getSettings, clock = { now: () => Date.now() }, options = {}, log = () => {},
    randomId = () => randomBytes(4).toString('hex') }) {
    const cfg = { ...DEFAULTS, ...options };
    const memory = { connected: null, reason: null, allowance: null, checkedAt: 0, allowanceUntil: 0, gateUntil: 0, syncFailures: 0 };
    let ready = false;
    let recovered = false;
    let instance = null;
    let chain = Promise.resolve();

    const serial = (fn) => {
        const run = chain.then(fn, fn);
        chain = run.catch(() => {});
        return run;
    };

    // ---- start-up ------------------------------------------------------------------------------------------------
    async function init(now) {
        if (ready) return;
        instance = await repo.kvGet('instance');
        if (!instance) { instance = randomId(); await repo.kvSet('instance', instance); }
        if ((await repo.kvGet('cursorMs')) === null) await repo.kvSet('cursorMs', 0);
        if ((await repo.kvGet('summaryFromMs')) === null) {
            await repo.kvSet('summaryFromMs', now - 1);
            // A first start after the summary hour waits for tomorrow's summary; before it, today's summary covers the start.
            const settings = normalizeSettings(await getSettings());
            await repo.kvSet('lastSummaryDay', new Date(now).getUTCHours() >= settings.summaryHourUtc ? isoDay(now) : null);
        }
        ready = true;
    }

    // After a restart every entry without a final state is submitted again, under the id it already had.
    async function recover(now) {
        if (recovered) return;
        const active = await repo.listEntries({ states: [STATE.PENDING, STATE.NOT_CONNECTED, STATE.DEFERRED], limit: 1000 });
        for (const entry of active) {
            await repo.updateEntry(entry.deliveryId, { state: STATE.PENDING, nextAttemptAt: now, note: 'restart_resubmit', updatedAt: now });
        }
        recovered = true;
    }

    // ---- new findings ------------------------------------------------------------------------------------------------
    async function setEmailState(findingId, status) {
        try { await findingsSource.setEmailState(findingId, status); return true; } catch (error) {
            memory.syncFailures += 1;
            log(`could not set e-mail state of ${findingId}: ${error?.message || error}`);
            return false;
        }
    }

    const isImmediate = (finding) => IMMEDIATE_RULES.has(finding?.rule) || finding?.kind === 'disabled-agent-running';

    // The hold runs from the newest alert of the agent that may have been sent. An entry that ended with nothing sent (CSV
    // Mail refused the input, the mail server refused every recipient) neither starts nor extends it.
    async function holdRunning(agent, now) {
        const recent = await repo.listEntries({ kind: KIND.ALERT, agent, newestFirst: true, limit: cfg.holdLookback });
        const last = recent.find(mayHaveBeenSent);
        return last && last.createdAt + cfg.holdMs > now ? last : null;
    }

    async function scan(settings, now) {
        const cursor = Number(await repo.kvGet('cursorMs')) || 0;
        const list = (await findingsSource.listNewFindings({ since: cursor })) || [];
        // Open High findings of any age: a rating raised later (a repeat, the AI second opinion) reaches the notifier
        // here whatever its time stamps say. The per-finding record keeps each from being sent twice.
        const high = typeof findingsSource.listHighFindings === 'function' ? (await findingsSource.listHighFindings()) || [] : [];
        const merged = new Map(high.map((finding) => [findingIdentity(finding), finding]));
        for (const finding of list) merged.set(findingIdentity(finding), finding);
        if (!merged.size) return;
        const sorted = [...merged.values()].sort((a, b) => (stampOf(a) - stampOf(b)) || String(a.id).localeCompare(String(b.id)));
        const seen = await repo.getSeen(sorted.map(findingIdentity));
        const active = settings.enabled && settings.recipients.length > 0;
        const listed = new Set(list);
        let maxStamp = cursor;
        for (const finding of sorted) {
            if (listed.has(finding)) maxStamp = Math.max(maxStamp, stampOf(finding));
            // A reopened finding is another occurrence: its identity carries the event, so it is alerted again once.
            const identity = findingIdentity(finding);
            if (finding.severity !== 'high' || seen[identity]) continue;
            const agent = String(finding.agent || 'unknown');
            if (!active) {
                await repo.markSeen({ findingId: identity, disposition: 'skipped', deliveryId: null, agent, at: now });
                await setEmailState(finding.id, { state: 'skipped', at: now });
                continue;
            }
            const hold = isImmediate(finding) ? null : await holdRunning(agent, now);
            if (hold) {
                await repo.markSeen({ findingId: identity, disposition: 'held', deliveryId: hold.deliveryId, agent, at: now });
                await setEmailState(finding.id, { state: 'held', deliveryId: hold.deliveryId, until: hold.createdAt + cfg.holdMs, at: now });
                continue;
            }
            const { subject, body } = buildAlert(finding, { holdMs: cfg.holdMs });
            const entry = newEntry({ deliveryId: makeDeliveryId(instance, KIND.ALERT, identity), kind: KIND.ALERT, agent, now,
                recipients: settings.recipients, subject, body, findingIds: [identity] });
            const stored = await repo.insertEntry(entry, { findingId: identity, disposition: 'alert', deliveryId: entry.deliveryId, agent, at: now });
            if (!stored.duplicate) await setEmailState(finding.id, emailStatusOf(stored.entry));
        }
        if (maxStamp > cursor) await repo.kvSet('cursorMs', maxStamp);
    }

    // ---- the daily summary ---------------------------------------------------------------------------------------
    async function enqueueSummary(settings, now, { manual = false } = {}) {
        const from = Number(await repo.kvGet('summaryFromMs')) || 0;
        const findings = ((await findingsSource.listNewFindings({ since: from })) || []).filter((finding) => stampOf(finding) > from && stampOf(finding) <= now);   // the window is (from, now]
        const offAgents = (await findingsSource.listOffAgents()) || [];
        const gaps = (await findingsSource.listGaps({ from, to: now })) || [];
        const seen = await repo.getSeen(findings.map(findingIdentity));
        const marks = new Map();
        for (const finding of findings) {
            const record = seen[findingIdentity(finding)];
            if (record) marks.set(finding.id, record.disposition === 'alert' ? 'e-mailed at once' : record.disposition === 'held' ? 'held after an earlier alert' : 'no alert e-mail');
        }
        if (!findings.length && !offAgents.length && !gaps.length && !manual) { await repo.kvSet('summaryFromMs', now); return null; }
        const { subject, body } = buildSummary({ findings, offAgents, gaps, from, to: now, marks, cap: cfg.summaryListCap, gapCap: cfg.summaryGapCap });
        const entry = newEntry({ deliveryId: makeDeliveryId(instance, KIND.SUMMARY, summaryKey(now, manual)), kind: KIND.SUMMARY, now,
            recipients: settings.recipients, subject, body, findingIds: findings.slice(0, 500).map(findingIdentity) });
        // Stored first, then the window moves: a crash in between re-creates the same entry (same id) and loses nothing.
        const stored = (await repo.insertEntry(entry)).entry;
        await repo.kvSet('summaryFromMs', now);
        return stored;
    }

    async function summaryIfDue(settings, now) {
        const day = isoDay(now);
        if ((await repo.kvGet('lastSummaryDay')) === day || new Date(now).getUTCHours() < settings.summaryHourUtc) return;
        if (settings.enabled && settings.recipients.length) await enqueueSummary(settings, now);
        else await repo.kvSet('summaryFromMs', now);   // nothing accumulates while e-mail is off
        await repo.kvSet('lastSummaryDay', day);
    }

    // ---- sending -----------------------------------------------------------------------------------------------------
    function mergeResults(entry, response) {
        const results = { ...entry.results };
        for (const { address, result } of response.recipients) {
            if (!entry.recipients.includes(address)) continue;
            if (results[address] === 'accepted' || results[address] === 'rejected') continue;
            results[address] = result;
        }
        return results;
    }

    // Only a status that shows the allowance spent says "allowance". When the status cannot be read the cause is unknown, and
    // an unknown cause is a transport problem: it does not hold back every other alert behind a spent allowance.
    async function deferralCause(kind) {
        let status = null;
        try { status = await csvMail.status({}); } catch { status = null; }
        if (status?.ok === true && status.allowance) {
            memory.allowance = status.allowance;
            const room = kind === KIND.ALERT ? status.allowance.availableForAlerts : status.allowance.availableForSummary;
            return Number(room) > 0 ? 'transport' : 'allowance';
        }
        return 'transport';
    }

    async function applySuccess(entry, response, now) {
        const next = { ...entry, results: mergeResults(entry, response) };
        const hasUncertain = Object.values(next.results).includes('uncertain');
        const patch = { results: next.results, hasUncertain, updatedAt: now, attempts: 0, note: response.replayed ? 'replayed' : null };
        if (Object.values(next.results).includes('deferred')) {
            // CSV Mail answers "deferred" for a spent allowance and for a message it could not hand to the mail server. The
            // status tells which: an allowance with room left means the second. A repeat of the same delivery id after
            // `deferredUntil` re-attempts the deferred recipients only.
            const until = toMs(response.deferredUntil) ?? now + cfg.healthProbeMs;
            const retryAt = Math.max(until, now) + cfg.deferredSlackMs;
            const cause = await deferralCause(entry.kind);
            Object.assign(patch, { state: STATE.DEFERRED, nextAttemptAt: retryAt, deferredUntil: until, note: cause });
            if (cause === 'allowance' && entry.kind === KIND.ALERT) memory.allowanceUntil = Math.max(memory.allowanceUntil, retryAt);
        } else {
            Object.assign(patch, { state: finalStateOf(next), nextAttemptAt: null, deferredUntil: null, finalAt: now });
        }
        memory.connected = true;
        memory.reason = null;
        return repo.updateEntry(entry.deliveryId, patch);
    }

    async function applyRefusal(entry, response, now) {
        if (response.code === 'rejected') {
            // A thrown tool error for this input: it would be refused again, so the entry ends here and the page says so.
            return { stop: null, entry: await repo.updateEntry(entry.deliveryId, { state: STATE.FAILED, nextAttemptAt: null, finalAt: now,
                updatedAt: now, note: `rejected: ${String(response.reason || '').slice(0, 120)}` }) };
        }
        if (response.code === 'not_connected' || response.code === 'denied') {
            memory.connected = response.code === 'denied' ? memory.connected : false;
            memory.reason = response.reason ?? null;
            memory.checkedAt = now;
            return { stop: 'not_connected', entry: await repo.updateEntry(entry.deliveryId, { state: STATE.NOT_CONNECTED, nextAttemptAt: null,
                note: response.code === 'denied' ? 'access_denied' : 'not_connected', updatedAt: now }) };
        }
        // busy, stopping or an unexpected error: temporary, never "not connected".
        if (response.code === 'busy' || response.code === 'stopping') {
            // Service-wide states: every entry waits, behind one gate, with a growing delay.
            const attempts = (entry.attempts || 0) + 1;
            const delay = backoffDelayMs(response.code, attempts);
            memory.gateUntil = Math.max(memory.gateUntil, now + delay);
            return { stop: 'gate', entry: await repo.updateEntry(entry.deliveryId, { state: STATE.PENDING, attempts, nextAttemptAt: now + delay, note: response.code, updatedAt: now }) };
        }
        // An unexpected error belongs to this entry's attempt: it backs off on its own (30 s growing to 30 min, stored on the
        // entry) and holds nobody else back, so another agent's alert and the summary are still attempted. The count is of
        // consecutive errors; after `maxErrorAttempts` the entry ends as failed (partial when some recipient was already served by an
        // earlier attempt). Nothing was sent by this entry, so it never starts a hold.
        const attempts = (entry.note === 'error' ? entry.attempts || 0 : 0) + 1;
        log(`CSV Mail send failed: ${response.reason}`);
        // The attempt may have taken as long as the client timeout: the backoff runs from its end, not from the pass's start.
        const finished = Math.max(now, clock.now());
        if (attempts >= cfg.maxErrorAttempts) {
            return { stop: 'error', entry: await repo.updateEntry(entry.deliveryId, { state: finalStateOf(entry), attempts, nextAttemptAt: null, finalAt: finished, updatedAt: finished, note: GAVE_UP_NOTE }) };
        }
        return { stop: 'error', entry: await repo.updateEntry(entry.deliveryId, { state: STATE.PENDING, attempts, nextAttemptAt: finished + backoffDelayMs('error', attempts), note: 'error', updatedAt: finished }) };
    }

    async function submit(entry, now) {
        const toSend = recipientsToSend(entry);
        if (!toSend.length) {
            return { stop: null, entry: await repo.updateEntry(entry.deliveryId, { state: finalStateOf(entry), nextAttemptAt: null, finalAt: now, updatedAt: now }) };
        }
        const input = { deliveryId: entry.submitId, kind: entry.kind, recipients: toSend, subject: entry.subject, body: entry.body };
        const problem = validateSendInput(input);
        if (problem) {
            const results = { ...entry.results };
            for (const address of toSend) results[address] = 'rejected';
            return { stop: null, entry: await repo.updateEntry(entry.deliveryId, { state: STATE.FAILED, results, nextAttemptAt: null, finalAt: now, updatedAt: now, note: `invalid_payload: ${problem}` }) };
        }
        let response;
        try { response = await csvMail.send(input); } catch (error) { response = { ok: false, code: 'error', reason: error?.message || 'send failed' }; }
        if (response?.ok === true) return { stop: null, entry: await applySuccess(entry, response, now) };
        return applyRefusal(entry, response || { code: 'error', reason: 'no answer' }, now);
    }

    async function submitDue(now, settings) {
        const active = await repo.listEntries({ states: [STATE.PENDING, STATE.DEFERRED], limit: 1000 });
        const due = active.filter((entry) => entry.nextAttemptAt !== null && entry.nextAttemptAt <= now);
        // Alerts before summaries; within a kind the entry that has waited longest for its turn first, so an entry that keeps
        // failing (its next attempt is later each time) does not keep the others from theirs.
        due.sort((a, b) => (a.kind === b.kind ? (a.nextAttemptAt - b.nextAttemptAt) || (a.createdAt - b.createdAt) : a.kind === KIND.ALERT ? -1 : 1));
        let gated = false;
        let disconnected = false;
        for (const entry of due) {
            if (disconnected) {
                // CSV Mail said it is not connected a moment ago: the rest wait for the slow probe, no send each.
                await repo.updateEntry(entry.deliveryId, { state: STATE.NOT_CONNECTED, nextAttemptAt: null, note: 'not_connected', updatedAt: now });
                continue;
            }
            if (gated || now < memory.gateUntil) { gated = true; continue; }
            if (entry.kind === KIND.ALERT && now < memory.allowanceUntil) continue;
            const result = await submit(entry, now);
            if (result.stop === 'not_connected') disconnected = true;
            else if (result.stop === 'gate') gated = true;
            else if (result.stop === 'error') {
                // A call that ended in an unexpected error (possibly after a 115 s timeout) ends the pass after its own backoff is
                // stored. The health is published now so the banner shows it while CSV Mail is wedged; the next pass tries the
                // next due entry, since this one's backoff is in the future.
                await publishHealth(settings, clock.now());
                break;
            }
        }
    }

    // ---- status probe (never sends) ------------------------------------------------------------------------------
    async function probe(now) {
        if (memory.checkedAt && now - memory.checkedAt < cfg.healthProbeMs) return;
        memory.checkedAt = now;
        const status = await csvMail.status({});
        if (status?.ok === true) {
            memory.connected = status.connected;
            memory.reason = status.reason ?? null;
            memory.allowance = status.allowance ?? null;
            if (status.connected) {
                const waiting = await repo.listEntries({ states: [STATE.NOT_CONNECTED], limit: 1000 });
                for (const entry of waiting) await repo.updateEntry(entry.deliveryId, { state: STATE.PENDING, nextAttemptAt: now, note: null, updatedAt: now });
            }
        } else if (status?.code === 'not_connected') {
            memory.connected = false;
            memory.reason = status.reason ?? null;
        } else if (status?.code === 'denied') {
            memory.reason = status.reason ?? null;
        }
        // busy, stopping and unexpected errors say nothing about the connection: the earlier knowledge stays.
    }

    // ---- states on findings ---------------------------------------------------------------------------------------
    const signature = (entry) => `${emailStateOf(entry)}|${entry.state}|${entry.hasUncertain ? 1 : 0}`;

    async function syncFindingStates() {
        memory.syncFailures = 0;
        const recent = await repo.listEntries({ newestFirst: true, limit: 200 });
        for (const entry of recent) {
            if (entry.syncedState === signature(entry)) continue;
            let ok = true;
            if (entry.kind === KIND.ALERT) {
                for (const id of entry.findingIds) ok = (await setEmailState(findingIdOf(id), emailStatusOf(entry))) && ok;
            } else {
                const seen = await repo.getSeen(entry.findingIds);
                for (const id of entry.findingIds) {
                    if (seen[id]?.disposition === 'alert') continue;   // an alerted finding keeps the state of its own e-mail
                    ok = (await setEmailState(findingIdOf(id), { ...emailStatusOf(entry), summaryState: entry.state })) && ok;
                }
            }
            if (ok) await repo.updateEntry(entry.deliveryId, { syncedState: signature(entry) });
        }
    }

    // A finding's record says it was alerted, held or skipped. While the finding is open that record is what keeps the next
    // pass from alerting it again, so only the records of findings that are gone or closed are pruned. When the open High
    // findings cannot be listed completely, no record is pruned and the pruning is tried again on the next pass.
    // Returns { keep, final }: `keep` is the identities to spare, or null when no record may be pruned; `final` says the pruning
    // counts as done for now (the list is at the store's cap, so asking again at once would only fetch it again) and is false
    // when the source failed, which is tried again on the next pass.
    async function openHighIdentities() {
        if (typeof findingsSource.listHighFindings !== 'function') return { keep: null, final: true };
        try {
            const open = (await findingsSource.listHighFindings()) || [];
            return open.length >= cfg.highListCap ? { keep: null, final: true } : { keep: open.map(findingIdentity), final: true };
        } catch (error) {
            log(`could not list the open High findings for pruning: ${error?.message || error}`);
            return { keep: null, final: false };
        }
    }

    async function maintenance(now) {
        const last = Number(await repo.kvGet('lastPruneAt')) || 0;
        if (now - last < cfg.pruneEveryMs) return;
        const before = now - cfg.pruneAfterMs;
        const { keep, final } = await openHighIdentities();
        await repo.prune(keep ? { before, keepSeen: keep } : { before, pruneSeen: false });
        if (final) await repo.kvSet('lastPruneAt', now);
    }

    async function publishHealth(settings, now) {
        const entries = await repo.listEntries({ newestFirst: true, limit: 200 });
        const health = computeHealth({ entries, settings, now, memory });
        await repo.kvSet('health', health);
        return health;
    }

    async function pass(now, { submitOnly = false } = {}) {
        const settings = normalizeSettings(await getSettings());
        await init(now);
        await recover(now);
        if (!submitOnly) {
            await scan(settings, now);
            await summaryIfDue(settings, now);
        }
        await probe(now);
        await submitDue(now, settings);
        await syncFindingStates();
        await maintenance(now);
        return { settings, health: await publishHealth(settings, clock.now()) };
    }

    return {
        // One pass: new findings, the summary when due, the status probe when due, every due submission, state sync.
        tick: () => serial(async () => { const now = clock.now(); const { health } = await pass(now); return { now, health }; }),
        // The admin's "send the summary now" and the tests' trigger. An empty summary is sent only when forced.
        sendSummaryNow: ({ force = true } = {}) => serial(async () => {
            const now = clock.now();
            const settings = normalizeSettings(await getSettings());
            await init(now);
            if (!settings.enabled || !settings.recipients.length) return { skipped: 'not_configured' };
            const entry = await enqueueSummary(settings, now, { manual: force });
            await pass(now, { submitOnly: true });
            return { entry: entry ? await repo.getEntry(entry.deliveryId) : null };
        }),
        getHealth: () => serial(async () => {
            const settings = normalizeSettings(await getSettings());
            return computeHealth({ entries: await repo.listEntries({ newestFirst: true, limit: 200 }), settings, now: clock.now(), memory });
        }),
        async run({ signal, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
            while (!signal?.aborted) {
                try { await this.tick(); } catch (error) { log(`notifier pass failed: ${error?.message || error}`); }
                if (!signal?.aborted) await sleep(cfg.pollMs);
            }
        },
    };
}
