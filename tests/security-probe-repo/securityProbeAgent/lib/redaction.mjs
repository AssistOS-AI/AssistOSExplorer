import { fail } from './errors.mjs';

const SENSITIVE_KEY_PATTERN = /(secret|token|password|passwd|credential|cookie|session|privatekey|assertion(?!s)|authorization|api_?key)/i;
const SECRET_VALUE_PATTERNS = [
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----)/g,
    /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
];
const RAW_CONTENT_KEYS = new Set(['rawContent', 'rawBytes', 'fileContent', 'fileBytes', 'unmaskedCmd', 'cmdlineRaw']);

export function redactText(text, maxLength = 2000) {
    let out = String(text ?? '');
    for (const pattern of SECRET_VALUE_PATTERNS) {
        out = out.replace(pattern, '[REDACTED]');
    }
    if (out.length > maxLength) {
        out = `${out.slice(0, maxLength)}...[truncated]`;
    }
    return out;
}

export function redactValue(value, depth = 0) {
    if (depth > 16) return '[MAX_DEPTH]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactText(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (SENSITIVE_KEY_PATTERN.test(key) || RAW_CONTENT_KEYS.has(key)) {
                out[key] = '[REDACTED]';
                continue;
            }
            out[key] = redactValue(entry, depth + 1);
        }
        return out;
    }
    return String(value);
}

export function assertWithinByteLimit(value, maxBytes, label = 'payload') {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxBytes) {
        throw fail('payload_too_large', `${label} exceeds maximum size of ${maxBytes} bytes (${bytes} bytes).`);
    }
    return bytes;
}

export function escapeMarkdownCell(value) {
    return redactText(String(value ?? ''), 500)
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/[\r\n]+/g, ' ')
        .trim();
}
