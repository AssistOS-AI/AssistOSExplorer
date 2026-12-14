// Notifier constants (plan 4.5, contracts/csvmail-alert-tools.md). Nothing here reads the clock or the environment.

export const CSV_MAIL_AGENT = 'csvMailAgent';
export const TOOL_SEND = 'csvmail_alert_send';
export const TOOL_STATUS = 'csvmail_alert_status';

// Limits fixed by the CSV Mail contract; the notifier enforces them before it calls.
export const LIMITS = Object.freeze({
    subject: 200,
    body: 20_000,
    recipients: 10,
    deliveryId: 128,
});

export const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
// The rule CSV Mail applies to an address (csvMailAgent/src/csv.mjs `email`), applied here to the settings list.
export const EMAIL_PATTERN = /^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/;

export const KIND = Object.freeze({ ALERT: 'alert', SUMMARY: 'summary' });

// Outbox entry states. `pending` covers a first attempt and every retry after busy, stopping or an unexpected error.
export const STATE = Object.freeze({
    PENDING: 'pending',
    NOT_CONNECTED: 'not_connected',
    DEFERRED: 'deferred',
    SENT: 'sent',
    PARTIAL: 'partial',
    FAILED: 'failed',
});
export const FINAL_STATES = Object.freeze([STATE.SENT, STATE.PARTIAL, STATE.FAILED]);
export const ACTIVE_STATES = Object.freeze([STATE.PENDING, STATE.NOT_CONNECTED, STATE.DEFERRED]);

export const RECIPIENT_RESULTS = Object.freeze(['accepted', 'rejected', 'uncertain', 'deferred']);
export const SEND_STATES = Object.freeze(['sent', 'partial', 'deferred', 'failed']);
export const REFUSAL_CODES = Object.freeze(['not_connected', 'busy', 'stopping']);

// Health warning codes shown on the page banner.
export const GAVE_UP_NOTE = 'gave up after repeated CSV Mail errors';

export const WARNING = Object.freeze({
    NOT_CONNECTED: 'csvmail_not_connected',
    ALLOWANCE: 'email_allowance_exhausted',
    BUSY: 'csvmail_busy',
    ERROR: 'csvmail_error',
    DENIED: 'csvmail_access_denied',
    CONFIG: 'csvmail_config_error',
    GAVE_UP: 'csvmail_gave_up',
    UNCERTAIN: 'email_uncertain',
    FAILED: 'email_failed',
    NO_RECIPIENTS: 'email_no_recipients',
    TRIMMED: 'email_recipients_trimmed',
    STATE_SYNC: 'email_state_sync_failed',
});

// A High finding with one of these rules goes out at once even while the agent's one-hour hold is running. The rule id
// of the "Disabled agent is running again" entry is not fixed by the contract; the coordinator confirms the name.
export const IMMEDIATE_RULES = Object.freeze(new Set([
    'disabled-agent-running',
    'disabled-agent-running-again',
    'agent-disabled-running',
]));

export const DEFAULTS = Object.freeze({
    pollMs: 15_000,                  // how often new findings are looked up: a High alert leaves within about a minute
    holdMs: 60 * 60 * 1000,          // further High findings of one agent are held for one hour
    healthProbeMs: 15 * 60 * 1000,   // status-only probe (no send); also the only re-check of "not connected"
    summaryHourUtc: 7,
    deferredSlackMs: 1000,
    pruneAfterMs: 90 * 24 * 60 * 60 * 1000,
    pruneEveryMs: 24 * 60 * 60 * 1000,
    sendTimeoutMs: 115_000,          // CSV Mail bounds an alert send to 100 s (its tool timeout is 120 s)
    statusTimeoutMs: 10_000,
    maxErrorAttempts: 50,            // consecutive unexpected CSV Mail errors on one entry before it ends as failed
    holdLookback: 50,                // newest alert entries of an agent looked through for the one that started its hold
    highListCap: 2000,               // most open High findings the findings source answers with (store.openHighFindings)
    summaryListCap: 60,
    summaryGapCap: 100,
});

// Growing delays between attempts after a temporary refusal. attempts is the number of consecutive refusals so far.
export const BACKOFF = Object.freeze({
    busy: { baseMs: 15_000, capMs: 15 * 60 * 1000 },
    stopping: { baseMs: 30_000, capMs: 5 * 60 * 1000 },
    error: { baseMs: 30_000, capMs: 30 * 60 * 1000 },
});

export function backoffDelayMs(kind, attempts) {
    const { baseMs, capMs } = BACKOFF[kind] || BACKOFF.error;
    const step = Math.max(0, Math.floor(Number(attempts) || 1) - 1);
    return Math.min(capMs, baseMs * 2 ** Math.min(step, 20));
}

// Settings the notifier reads, under core's `email` object (lib/settings.mjs keeps `email.recipients` today). `enabled`
// defaults to on: with no recipient nothing is sent and the banner says so. Core adopts the two extra fields.
export const NOTIFIER_SETTINGS_DEFAULTS = Object.freeze({
    email: Object.freeze({ enabled: true, recipients: Object.freeze([]), summaryHourUtc: DEFAULTS.summaryHourUtc }),
});
