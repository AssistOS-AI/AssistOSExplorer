import { callAgentTool, ensureSuccess, parseToolResult } from '/explorer/services/infrastructure/explorerApi.js';
import { fetchMarketplaceProof } from '/explorer/services/infrastructure/authApi.js';
import { toolFailure } from './security-monitor-model.js';
import { postMarketplaceDisable } from './security-monitor-stop.js';

const AGENT = 'securityMonitorAgent';
const RETRY_DELAYS_MS = [300, 900, 1_800];

// Calls one Security Monitor tool. The Router answers a stale browser proof or a changed edge generation before it
// forwards anything, so only those two failures are repeated, a few times, with a fresh client.
export async function callMonitor(name, args = {}, { signal } = {}) {
    for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted();
        try {
            const result = await callAgentTool(AGENT, name, args, { raw: true });
            signal?.throwIfAborted();
            ensureSuccess(result);
            const payload = parseToolResult(result) || {};
            if (payload.ok === false) throw new Error(payload.message || payload.error || 'Security Monitor request failed.');
            return payload;
        } catch (error) {
            signal?.throwIfAborted();
            const failure = toolFailure(error);
            const transient = /browser_csrf_invalid|edge_generation_changed/i.test(`${error?.message || error || ''} ${failure.code}`);
            if (!transient || attempt >= RETRY_DELAYS_MS.length) {
                // The tool's message says which field was wrong; the code alone does not.
                if (failure.code && failure.message !== error?.message) throw Object.assign(new Error(failure.message), { code: failure.code, cause: error });
                throw error;
            }
            window.webSkel?.appServices?.resetClient?.(AGENT);
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        }
    }
}

// One quiet read for the alert indicator of the account-menu entry. It differs from `callMonitor` on purpose: it goes to the
// agent's client directly, because Explorer's `callAgentTool` answers a lapsed session with an alert and a redirect to the
// login page, and an indicator that refreshes by itself must never raise either. It does not retry (the indicator asks again
// a minute later): a stale browser proof or a changed edge generation only resets the client for that next attempt, and any
// failure is thrown to the caller, which leaves the indicator empty.
export async function callMonitorQuietly(name, args = {}) {
    const client = window.webSkel?.appServices?.getClient?.(AGENT);
    if (!client || typeof client.callTool !== 'function') throw new Error('The Security Monitor client is not available.');
    try {
        const result = await client.callTool(name, args);
        ensureSuccess(result);
        const payload = parseToolResult(result) || {};
        if (payload.ok === false) throw new Error(payload.message || payload.error || 'Security Monitor request failed.');
        return payload;
    } catch (error) {
        if (/browser_csrf_invalid|edge_generation_changed/i.test(`${error?.message || error || ''} ${toolFailure(error).code}`)) window.webSkel?.appServices?.resetClient?.(AGENT);
        throw error;
    }
}

// The Marketplace's own disable call, with Explorer's proof (see security-monitor-stop.js).
export function disableAgent(body) {
    return postMarketplaceDisable(body, { fetchProof: () => fetchMarketplaceProof(), fetchImpl: (...parameters) => fetch(...parameters) });
}
