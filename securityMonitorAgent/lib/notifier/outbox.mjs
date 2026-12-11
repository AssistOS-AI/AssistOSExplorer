import { STATE } from './constants.mjs';

// One outbox entry (also the row the page shows). `deliveryId` is the id every attempt sends to CSV Mail, so a repeat after
// a restart, a refusal or a deferral is the same delivery: CSV Mail returns the stored result, or re-attempts only the
// recipients it had deferred. `submitId` is kept equal to it.
export const ENTRY_KEYS = Object.freeze([
    'deliveryId', 'kind', 'state', 'agent', 'createdAt', 'updatedAt', 'nextAttemptAt', 'attempts',
    'submitId', 'recipients', 'results', 'subject', 'body', 'findingIds', 'note', 'deferredUntil', 'syncedState',
    'hasUncertain', 'finalAt',
]);

export function newEntry({ deliveryId, kind, agent = null, now, recipients, subject, body, findingIds = [] }) {
    return {
        deliveryId,
        kind,
        state: STATE.PENDING,
        agent,
        createdAt: now,
        updatedAt: now,
        nextAttemptAt: now,
        attempts: 0,
        submitId: deliveryId,
        recipients: [...recipients],
        results: {},
        subject,
        body,
        findingIds: [...findingIds],
        note: null,
        deferredUntil: null,
        syncedState: null,
        hasUncertain: false,
        finalAt: null,
    };
}

// Whether an entry may have put a message in front of a recipient. A `failed` entry with no accepted and no uncertain
// recipient ended without anything sent (CSV Mail refused the input, or the mail server refused every address). Every other
// entry is sent, on its way (pending, deferred, not connected) or unconfirmed (uncertain). Only these start or extend the
// per-agent hold: a hold exists to spare the administrators a flood of mail, and nothing reached them.
export function mayHaveBeenSent(entry) {
    if (entry.state !== STATE.FAILED) return true;
    return entry.hasUncertain === true || Object.values(entry.results || {}).some((result) => result === 'accepted' || result === 'uncertain');
}

export const isFinal = (entry) => entry.state === STATE.SENT || entry.state === STATE.PARTIAL || entry.state === STATE.FAILED;

// Recipients that still need a send: no result yet, or deferred by the allowance.
export function recipientsToSend(entry) {
    return entry.recipients.filter((address) => {
        const result = entry.results[address];
        return result === undefined || result === 'deferred';
    });
}

// The one state a finding, the outbox and the page all show for an entry.
export function emailStateOf(entry) {
    if (entry.kind === 'summary') return 'in_summary';
    switch (entry.state) {
    case STATE.PENDING: return 'queued';
    case STATE.NOT_CONNECTED: return 'not_connected';
    case STATE.DEFERRED: return 'deferred';
    default: return entry.hasUncertain ? 'uncertain' : entry.state;
    }
}

// The outcome of an entry in words a finding's `email` field carries.
export function emailStatusOf(entry) {
    return {
        state: emailStateOf(entry),
        deliveryId: entry.deliveryId,
        outbox: entry.state,
        uncertain: entry.hasUncertain === true,
        at: entry.updatedAt,
        ...(entry.deferredUntil ? { deferredUntil: entry.deferredUntil } : {}),
    };
}

// Contract states from the per-recipient results of an entry that has no deferred recipient left.
export function finalStateOf(entry) {
    const values = entry.recipients.map((address) => entry.results[address]);
    const accepted = values.filter((value) => value === 'accepted').length;
    if (accepted === values.length && values.length > 0) return STATE.SENT;
    if (accepted === 0) return STATE.FAILED;
    return STATE.PARTIAL;
}
