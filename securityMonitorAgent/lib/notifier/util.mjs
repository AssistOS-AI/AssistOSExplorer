import { createHash } from 'node:crypto';
import { DEFAULTS, EMAIL_PATTERN, LIMITS, NOTIFIER_SETTINGS_DEFAULTS } from './constants.mjs';

// A time as epoch milliseconds. The store may publish numbers or ISO strings; anything else is null.
export function toMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

export const isoTime = (ms) => new Date(ms).toISOString();
export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// What the notifier remembers a finding by: its id, and for a finding that a new event reopened also the event, so that the
// same finding is alerted again for a new occurrence and never twice for one. `~` separates them; ids are digits.
export function findingIdentity(finding) {
    const id = String(finding?.id ?? '');
    return finding?.event ? `${id}~${createHash('sha256').update(String(finding.event)).digest('hex').slice(0, 12)}` : id;
}
export const findingIdOf = (identity) => String(identity).split('~')[0];

// One line of plain text: control characters (including CR and LF) become spaces, runs of blanks collapse, and the
// result is cut to `max` characters with an ellipsis.
export function oneLine(value, max) {
    if (value === null || value === undefined) return '';
    const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

export function clipText(text, max, notice = '\n[truncated]') {
    const value = String(text ?? '');
    if (value.length <= max) return value;
    return `${value.slice(0, Math.max(0, max - notice.length))}${notice}`;
}

// Distinct, valid addresses from the settings list, at most LIMITS.recipients. Returns what was dropped as well so the
// page can show why a recipient receives nothing.
export function normalizeRecipients(list) {
    const recipients = [];
    const invalid = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
        const address = String(raw ?? '').trim().toLowerCase();
        if (!address) continue;
        if (address.length > 254 || !EMAIL_PATTERN.test(address)) { invalid.push(oneLine(address, 100)); continue; }
        if (seen.has(address)) continue;
        seen.add(address);
        if (recipients.length >= LIMITS.recipients) { invalid.push(oneLine(address, 100)); continue; }
        recipients.push(address);
    }
    return { recipients, invalid };
}

// The notifier's view of the stored settings: the `email` object (recipients, and optionally enabled and summaryHourUtc).
export function normalizeSettings(raw) {
    const source = raw && typeof raw === 'object' && raw.email && typeof raw.email === 'object' ? raw.email : {};
    const hour = source.summaryHourUtc === undefined ? NOTIFIER_SETTINGS_DEFAULTS.email.summaryHourUtc : source.summaryHourUtc;
    const { recipients, invalid } = normalizeRecipients(source.recipients ?? NOTIFIER_SETTINGS_DEFAULTS.email.recipients);
    return {
        enabled: source.enabled !== false,
        recipients,
        invalidRecipients: invalid,
        summaryHourUtc: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULTS.summaryHourUtc,
    };
}

// For core's settings validation of the `email` object: returns an error text or null.
export function validateEmailSettingsPatch(email) {
    if (!email || typeof email !== 'object') return null;
    if ('enabled' in email && typeof email.enabled !== 'boolean') return 'email.enabled must be true or false';
    if ('recipients' in email) {
        if (!Array.isArray(email.recipients) || email.recipients.length > LIMITS.recipients) {
            return `email.recipients must be a list of at most ${LIMITS.recipients} addresses`;
        }
        const { invalid } = normalizeRecipients(email.recipients);
        if (invalid.length) return `invalid e-mail address: ${invalid[0]}`;
    }
    if ('summaryHourUtc' in email && !(Number.isInteger(email.summaryHourUtc) && email.summaryHourUtc >= 0 && email.summaryHourUtc <= 23)) {
        return 'email.summaryHourUtc must be a whole number from 0 to 23';
    }
    return null;
}
