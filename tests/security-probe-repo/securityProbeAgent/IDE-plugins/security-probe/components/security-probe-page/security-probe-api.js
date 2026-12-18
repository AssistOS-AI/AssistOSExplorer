import { MONITOR_AGENT, PROBE_AGENT } from './security-probe-contract.js';

/**
 * Structured API error for quiet client calls.
 */
export class ProbeApiError extends Error {
    constructor(message, { code = 'api_error', status = null, sessionExpired = false, unavailable = false, transient = false, aborted = false } = {}) {
        super(message || code);
        this.name = 'ProbeApiError';
        this.code = String(code || 'api_error');
        this.status = status;
        this.sessionExpired = sessionExpired === true;
        this.unavailable = unavailable === true;
        this.transient = transient === true;
        this.aborted = aborted === true;
    }
}

export function parseToolResultLocal(raw) {
    if (raw === null || raw === undefined) return {};
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        } catch {
            return { message: raw };
        }
    }
    if (typeof raw === 'object') {
        if (Array.isArray(raw.content)) {
            const textPart = raw.content.find((entry) => entry && entry.type === 'text' && typeof entry.text === 'string');
            if (textPart) {
                try {
                    return JSON.parse(textPart.text);
                } catch {
                    return { message: textPart.text };
                }
            }
        }
        return raw;
    }
    return {};
}

function classifyFailure(error, payload = null) {
    const status = Number.isFinite(error?.status) ? error.status : (Number.isFinite(payload?.status) ? payload.status : null);
    const code = String(payload?.error || payload?.code || error?.code || '');
    const msg = String(payload?.message || error?.message || error || '');
    const combined = `${code} ${msg}`.toLowerCase();

    const sessionExpired = status === 401
        || /\b401\b|unauthenticated|session_expired|session expired|authentication_required|invalid_session|unauthorized/i.test(combined);
    const transient = /browser_csrf_invalid|edge_generation_changed/i.test(combined);
    const unavailable = status === 503 || status === 404
        || /client is not available|agent_disabled|not running|no client|unavailable/i.test(combined);

    return { status, code: code || (sessionExpired ? 'session_expired' : unavailable ? 'client_unavailable' : 'api_error'), message: msg || 'Request failed.', sessionExpired, transient, unavailable };
}

function raceWithSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
        return Promise.reject(new ProbeApiError('Request aborted.', { code: 'aborted', aborted: true }));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(new ProbeApiError('Request aborted.', { code: 'aborted', aborted: true }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

/**
 * Invokes an agent MCP tool directly via `window.webSkel.appServices.getClient(agentName)`
 * without using Explorer's redirecting `callAgentTool`.
 * Never triggers global alerts or login redirects.
 */
export async function callAgentQuietly(agentName, toolName, args = {}, { signal, appServices } = {}) {
    if (signal?.aborted) {
        throw new ProbeApiError('Request aborted.', { code: 'aborted', aborted: true });
    }
    const services = appServices || globalThis.window?.webSkel?.appServices || globalThis.webSkel?.appServices;
    const client = services?.getClient?.(agentName);
    if (!client || typeof client.callTool !== 'function') {
        throw new ProbeApiError(`The ${agentName} client is unavailable.`, {
            code: 'client_unavailable',
            unavailable: true,
        });
    }

    let raw;
    try {
        raw = await raceWithSignal(Promise.resolve(client.callTool(toolName, args)), signal);
    } catch (error) {
        if (error instanceof ProbeApiError && error.aborted) throw error;
        const details = classifyFailure(error);
        if (details.transient) services?.resetClient?.(agentName);
        throw new ProbeApiError(details.message, details);
    }

    if (signal?.aborted) {
        throw new ProbeApiError('Request aborted.', { code: 'aborted', aborted: true });
    }
    if (raw && raw.isError === true) {
        const payload = parseToolResultLocal(raw);
        const details = classifyFailure(null, payload);
        if (details.transient) services?.resetClient?.(agentName);
        throw new ProbeApiError(details.message, details);
    }

    const payload = parseToolResultLocal(raw);
    if (payload && payload.ok === false) {
        const details = classifyFailure(null, payload);
        if (details.transient) services?.resetClient?.(agentName);
        throw new ProbeApiError(details.message, details);
    }
    return payload;
}

export function callProbe(toolName, args = {}, options = {}) {
    return callAgentQuietly(PROBE_AGENT, toolName, args, options);
}

export function callMonitor(toolName, args = {}, options = {}) {
    return callAgentQuietly(MONITOR_AGENT, toolName, args, options);
}
