import { LOGIN_LIMIT, RENEWAL_MARGIN_MS, readPinnedLogin } from './pinned-login.mjs';

const invalid = () => new Error('Unsupported Claude login');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function checkClaudeLogin(bytes, now = Date.now()) {
    if (bytes.length > LOGIN_LIMIT) throw invalid();
    let source;
    // A parser message can quote the file.
    try { source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw invalid(); }
    if (!record(source)) throw invalid();
    const login = source.claudeAiOauth;
    if (login === undefined || login === null) return;
    if (!record(login)) throw invalid();
    // API keys and long-lived tokens have no expiry and are never renewed.
    if (login.expiresAt === undefined || login.expiresAt === null) return;
    if (!Number.isFinite(login.expiresAt) || login.expiresAt <= now + RENEWAL_MARGIN_MS) throw invalid();
}

export const verifyClaudeLogin = (pinned, now, descriptors) => readPinnedLogin(pinned, bytes => checkClaudeLogin(bytes, now), descriptors);
