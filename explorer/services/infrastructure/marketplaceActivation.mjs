import { fetchMarketplaceProof } from './authApi.js';

const ENDPOINT = '/api/marketplace/agents';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const TRANSIENT = new Set([502, 503, 504]);
const UPDATE_POLL_MIN_INTERVAL_MS = 10_000;
const UPDATE_OUTCOME_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/u;

function requestError(response, data) {
    return Object.assign(new Error(data?.message || data?.error || `Marketplace request failed (${response.status})`), {
        status: response.status,
        code: data?.error,
        recoveryId: data?.recoveryId,
    });
}

export function isFailedMarketplaceAgentUpdate(data) {
    return data?.exit === 1 && typeof data.outcome === 'string' && UPDATE_OUTCOME_CODE.test(data.outcome);
}

function updatePollDelay(retryAfter, pollIntervalMs) {
    const value = retryAfter?.trim();
    const retryAfterMs = /^\d+$/u.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
    // Larger values would wrap the timer and poll before the observation deadline.
    return Math.min(2_147_483_647, Math.max(UPDATE_POLL_MIN_INTERVAL_MS, pollIntervalMs, retryAfterMs || 0));
}

function validOperation(operation, expected, pendingOnly = false) {
    return operation && UUID.test(operation.id) && operation.agentRef === expected.agentRef
        && operation.mode === expected.mode && (!expected.id || operation.id === expected.id)
        && (pendingOnly ? operation.state === 'pending' : ['pending', 'succeeded', 'failed'].includes(operation.state));
}

function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        const abort = () => { cleanup(); reject(signal.reason); };
        const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
        signal.addEventListener('abort', abort, { once: true });
    });
}

async function requestJson(url, options, signal, requestTimeoutMs) {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException('Marketplace request timed out.', 'TimeoutError')), requestTimeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        const data = await response.json().catch(() => ({}));
        controller.signal.throwIfAborted();
        return { response, data };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

export async function activateMarketplaceAgent(body, {
    signal, proofFetcher = fetchMarketplaceProof,
    pollIntervalMs = 2_000, requestTimeoutMs = 5_000, observationTimeoutMs = 600_000,
} = {}) {
    const send = async () => {
        const controller = new AbortController();
        const abort = () => controller.abort(signal.reason);
        signal?.throwIfAborted();
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => controller.abort(new DOMException('Marketplace request timed out.', 'TimeoutError')), requestTimeoutMs);
        try {
            const proof = await proofFetcher({ fetchImplementation: (url, options) => fetch(url, { ...options, signal: controller.signal }) });
            controller.signal.throwIfAborted();
            return await requestJson(ENDPOINT, {
                method: 'POST', credentials: 'include', cache: 'no-store',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', Prefer: 'respond-async', [proof.header]: proof.csrfToken },
                body: JSON.stringify(body),
            }, controller.signal, requestTimeoutMs);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    };
    let { response, data } = await send();
    if (response.status === 403 && ['csrf_invalid', 'browser_csrf_invalid'].includes(data?.error)) {
        ({ response, data } = await send());
    }
    if (!response.ok || data?.ok === false) throw requestError(response, data);
    if (response.status === 200) return data;
    const mode = String(body.mode || body.enableMode || '').trim().toLowerCase();
    const expected = { agentRef: String(body.agentRef || '').trim().split('/').filter(Boolean).join('/'), mode: mode === 'default' ? '' : mode };
    if (response.status !== 202 || data?.ok !== true || data.action !== 'enable_agent' || !validOperation(data.operation, expected, true)) {
        throw new Error('Invalid Marketplace activation receipt.');
    }
    expected.id = data.operation.id;
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => controller.abort(new DOMException('Agent activation observation timed out. Refresh Marketplace to check its state.', 'TimeoutError')), observationTimeoutMs);
    try {
        for (;;) {
            await delay(pollIntervalMs, controller.signal);
            let result;
            try {
                result = await requestJson(`${ENDPOINT}?operation=${encodeURIComponent(expected.id)}`, {
                    credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' },
                }, controller.signal, requestTimeoutMs);
            } catch (error) {
                controller.signal.throwIfAborted();
                if (error instanceof TypeError || error?.name === 'TimeoutError') continue;
                throw error;
            }
            if (TRANSIENT.has(result.response.status)) continue;
            if (!result.response.ok || result.data?.ok !== true) throw requestError(result.response, result.data);
            const operation = result.data.operation;
            if (result.response.status !== 200 || result.data.action !== 'enable_agent' || !validOperation(operation, expected)) {
                throw new Error('Invalid Marketplace operation status.');
            }
            if (operation.state === 'failed') throw new Error(operation.error?.message || 'Agent activation failed.');
            if (operation.state === 'succeeded') return result.data;
        }
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

export async function observeMarketplaceAgentUpdate(operationId, {
    signal, retryAfter, pollIntervalMs = UPDATE_POLL_MIN_INTERVAL_MS, requestTimeoutMs = 5_000, observationTimeoutMs = 600_000,
} = {}) {
    if (typeof operationId !== 'string' || !/^[a-f0-9]{32}$/u.test(operationId)) {
        throw new Error('Invalid agent update operation.');
    }
    const deadline = AbortSignal.timeout(observationTimeoutMs);
    const observation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const endpoint = `/api/marketplace/agent-updates?operation=${operationId}`;
    for (;;) {
        await delay(updatePollDelay(retryAfter, pollIntervalMs), observation);
        let reply;
        try {
            reply = await requestJson(endpoint, {
                credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' },
            }, observation, requestTimeoutMs);
        } catch (error) {
            observation.throwIfAborted();
            if (!(error instanceof TypeError) && error?.name !== 'TimeoutError') throw error;
        }
        retryAfter = reply?.response.headers?.get('Retry-After');
        if (!reply || reply.response.status === 429) continue;
        const {response, data} = reply;
        // A request rejected before the operation lookup says nothing about the accepted apply.
        if ([401, 403].includes(response.status) || (response.status === 409 && data?.error === 'agent_updates_disabled')) {
            throw requestError(response, data);
        }
        const pending = response.status === 202 && data?.outcome === 'running' && data.operationId === operationId;
        if (pending) continue;
        if ([0, 3, 4, 5].includes(data?.exit) || isFailedMarketplaceAgentUpdate(data)) return data;
        if (!TRANSIENT.has(response.status) || (typeof data?.recoveryId === 'string' && data.recoveryId)) {
            throw requestError(response, data);
        }
    }
}
