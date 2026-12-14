import { FINAL_STATES, GAVE_UP_NOTE, STATE, WARNING } from './constants.mjs';
import { isoTime } from './util.mjs';

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

const TEXT = Object.freeze({
    [WARNING.NOT_CONNECTED]: 'CSV Mail is not connected: alert e-mails are not sent. Findings appear on this page only.',
    [WARNING.DENIED]: 'CSV Mail refused the Security Monitor: alert e-mails are not sent.',
    [WARNING.CONFIG]: 'CSV Mail refused a message as invalid: it is not retried. This needs a configuration fix.',
    [WARNING.GAVE_UP]: 'CSV Mail kept answering with an unexpected error: some alerts were given up after repeated attempts and were not sent.',
    [WARNING.ALLOWANCE]: 'E-mail allowance exhausted: alerts are kept and sent when the allowance frees.',
    [WARNING.BUSY]: 'CSV Mail is busy or restarting: alerts are retried with a growing delay.',
    [WARNING.ERROR]: 'CSV Mail could not be reached for a send: alerts are retried with a growing delay.',
    [WARNING.UNCERTAIN]: 'Some e-mails have an unconfirmed result and are not resent automatically.',
    [WARNING.FAILED]: 'Some e-mails were rejected by the mail server.',
    [WARNING.NO_RECIPIENTS]: 'No valid e-mail recipient is set: alerts appear on this page only.',
    [WARNING.TRIMMED]: 'More than 10 recipients, or some invalid: only the first 10 valid, distinct addresses are used.',
    [WARNING.STATE_SYNC]: 'The e-mail state of some findings could not be updated.',
});

const warn = (code, extra = {}) => ({ code, text: TEXT[code], ...extra });

// The notifier's health, written to core after each pass so the status tool can show it while the notifier is down.
// `entries` is the newest part of the outbox; `memory` is what only the running notifier knows.
export function computeHealth({ entries, settings, now, memory }) {
    const warnings = [];
    const count = { pending: 0, not_connected: 0, deferred: 0, sent: 0, partial: 0, failed: 0, uncertain: 0 };
    let untilMs = null;
    let denied = false;
    let config = 0;
    let gaveUp = 0;
    let allowanceEntries = 0;
    let busy = false;
    let errored = false;
    let recentUncertain = 0;
    let recentFailed = 0;
    for (const entry of entries) {
        count[entry.state] = (count[entry.state] || 0) + 1;
        if (entry.state === STATE.NOT_CONNECTED) denied = denied || entry.note === 'access_denied';
        if (entry.state === STATE.PENDING) { busy = busy || entry.note === 'busy' || entry.note === 'stopping'; errored = errored || entry.note === 'error'; }
        if (entry.state === STATE.DEFERRED && entry.note === 'transport') errored = true;
        else if (entry.state === STATE.DEFERRED) { allowanceEntries += 1; if (entry.nextAttemptAt) untilMs = Math.max(untilMs ?? 0, entry.nextAttemptAt); }
        if (entry.state === STATE.FAILED && String(entry.note || '').startsWith('rejected') && (entry.finalAt ?? entry.updatedAt) > now - RECENT_MS) config += 1;
        const gave = FINAL_STATES.includes(entry.state) && entry.note === GAVE_UP_NOTE;
        if (gave && (entry.finalAt ?? entry.updatedAt) > now - RECENT_MS) gaveUp += 1;
        if (FINAL_STATES.includes(entry.state) && (entry.finalAt ?? entry.updatedAt) > now - RECENT_MS) {
            if (entry.hasUncertain) { recentUncertain += 1; count.uncertain += 1; }
            if (entry.state === STATE.FAILED && !gave) recentFailed += 1;
        }
    }
    if (memory.allowanceUntil > now) untilMs = Math.max(untilMs ?? 0, memory.allowanceUntil);
    const notConnected = count.not_connected > 0 || memory.connected === false;
    if (denied) warnings.push(warn(WARNING.DENIED));
    else if (notConnected) warnings.push(warn(WARNING.NOT_CONNECTED, memory.reason ? { reason: memory.reason } : {}));
    if (config) warnings.push(warn(WARNING.CONFIG, { count: config }));
    if (gaveUp) warnings.push(warn(WARNING.GAVE_UP, { count: gaveUp }));
    if (allowanceEntries > 0 || memory.allowanceUntil > now) warnings.push(warn(WARNING.ALLOWANCE, untilMs ? { until: isoTime(untilMs) } : {}));
    if (busy) warnings.push(warn(WARNING.BUSY));
    if (errored) warnings.push(warn(WARNING.ERROR));
    if (recentUncertain) warnings.push(warn(WARNING.UNCERTAIN, { count: recentUncertain }));
    if (recentFailed) warnings.push(warn(WARNING.FAILED, { count: recentFailed }));
    if (settings.enabled && !settings.recipients.length) warnings.push(warn(WARNING.NO_RECIPIENTS));
    if (settings.invalidRecipients?.length) warnings.push(warn(WARNING.TRIMMED, { count: settings.invalidRecipients.length }));
    if (memory.syncFailures > 0) warnings.push(warn(WARNING.STATE_SYNC, { count: memory.syncFailures }));
    return {
        at: now,
        enabled: settings.enabled,
        recipients: settings.recipients.length,
        connected: memory.connected,
        allowance: memory.allowance ?? null,
        counts: count,
        warnings,
    };
}
