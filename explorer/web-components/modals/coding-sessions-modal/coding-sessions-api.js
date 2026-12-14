import { readBrowserCsrfToken } from '../terminal-target-modal/terminal-target-modal.js';
import { retryOnStaleBrowserProof } from '../../../services/infrastructure/browserMutationRetry.js';

export async function codingSessionsRequest(action, dir, values = {}, { signal, fetchImpl = globalThis.fetch } = {}) {
    const response = await retryOnStaleBrowserProof(() => fetchImpl('/webtty/coding-sessions', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json', 'X-Ploinky-Browser-CSRF-Token': readBrowserCsrfToken() },
        body: JSON.stringify({ action, dir, ...values }),
    }));
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok !== true) {
        const error = new Error(response.status === 403 ? 'Administrator access is required.'
            : body.message || 'Coding sessions are unavailable. Refresh and try again.');
        if (response.status === 409 && body.error === 'CODING_SESSIONS_INTERFACE_CONFLICT'
            && /^[A-Za-z0-9_-]{32}$/u.test(body.conflict?.terminalId || '')
            && ['terminal', 'webchat'].includes(body.conflict?.surface)) {
            error.code = body.error;
            error.conflict = { terminalId: body.conflict.terminalId, surface: body.conflict.surface };
        }
        throw error;
    }
    return body;
}
