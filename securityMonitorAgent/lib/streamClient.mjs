// The client of Ploinky's private process inventory: `GET /api/edge/workspace-processes?follow=1[&after=<epoch>.<seq>]`
// and `POST /api/edge/workspace-processes` with the `policy` action (Phase 0 results 5.1 and 5.4, and the Router code
// at Ploinky dbd7561e: cli/server/workspaceProcesses/route.mjs and cli/server/edgeRoutePlan.js).
//
// Authentication is the one Workspace Monitor's lib/collector.mjs uses for /api/edge/workspace-metrics: the private
// Router assertion of /Agent/lib/agentAssertion.mjs, signed per request over method, path, the exact query string and
// the exact body bytes, sent in the `ploinky-agent-assertion` header to PLOINKY_INTERNAL_ROUTER_URL.
//
// What it does, in order, for every (re)connection: POST the switch list (a new, larger revision each time), then open
// the stream with the cursor of the last record the processor committed. Records are read as fast as they arrive into a
// bounded queue; a second loop hands them to the processor in batches, so a slow database never stops the reader (the
// Router ends a stream whose unsent records pass 8 MiB). A stream that ends is an ordinary disconnect: the cursor
// decides what is replayed. Only `gap` records mean a gap.
import { MAX_POLICY_ENTRIES, POLICY_ADOPT_MAX, QUALIFIED_AGENT } from './settings.mjs';

export { POLICY_ADOPT_MAX };
import { MonitorError } from './errors.mjs';

export const PRIVATE_PATH = '/api/edge/workspace-processes';
export const POLICY_BODY_MAX_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export const DEFAULT_BACKOFF = Object.freeze({ initialMs: 1000, maxMs: 30_000, throttledMs: 5000, reconnectMs: 250 });

function defaultSleep(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return; }
        const timer = setTimeout(done, ms);
        function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
        signal?.addEventListener('abort', done, { once: true });
    });
}

// The lists exactly as the Router validates them (validatePolicyRequest): qualified references only, unique, sorted. A
// list that cannot be sent whole is never trimmed silently, because a shorter `off` list would monitor an agent an
// administrator switched off.
export function canonicalPolicy({ off = [], scanPrivateHome = [], diskMetrics = [] } = {}) {
    const clean = (list) => [...new Set((Array.isArray(list) ? list : []).filter((entry) => typeof entry === 'string' && QUALIFIED_AGENT.test(entry)))].sort();
    const canonicalOff = clean(off);
    let canonicalScan = clean(scanPrivateHome);
    if (canonicalOff.length > MAX_POLICY_ENTRIES) throw new MonitorError('policy_too_large', 'More agents are switched off than the Router accepts in one list.');
    // Scanning more of the private home is the permissive direction, so the list may be cut to fit; the switch may not.
    if (canonicalScan.length > MAX_POLICY_ENTRIES) canonicalScan = canonicalScan.slice(0, MAX_POLICY_ENTRIES);
    const disk = ['io', 'openFiles'].filter(key => Array.isArray(diskMetrics) && diskMetrics.includes(key));
    return { off: canonicalOff, scanPrivateHome: canonicalScan, ...(disk.length ? { diskMetrics: disk } : {}) };
}

export function samePolicyLists(left, right) {
    const a = canonicalPolicy(left || {});
    const b = canonicalPolicy(right || {});
    return JSON.stringify(a) === JSON.stringify(b);
}

// The three error body shapes of Phase 0 results 5.4 (and a plain text body).
export function errorCodeOf(status, text) {
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (body && typeof body === 'object') {
        if (typeof body.code === 'string' && body.code) return body.code;
        if (typeof body.error === 'string' && body.error) return body.error;
        if (body.error && typeof body.error === 'object' && typeof body.error.code === 'string') return body.error.code;
    }
    return `http_${status}`;
}

async function boundedText(response) {
    try {
        const reader = response.body?.getReader?.();
        if (!reader) return (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
        const decoder = new TextDecoder();
        let text = '';
        for (;;) {
            const { value, done } = await reader.read();
            if (value) text += decoder.decode(value, { stream: !done });
            if (done || text.length > MAX_ERROR_BODY_BYTES) { try { await reader.cancel(); } catch { /* closing */ } break; }
        }
        return text.slice(0, MAX_ERROR_BODY_BYTES);
    } catch {
        return '';
    }
}

export function createStreamClient({
    env = process.env,
    fetchImpl = fetch,
    signImpl = null,
    now = () => Date.now(),
    sleep = defaultSleep,
    getPolicy,
    policyLog,
    getCursor,
    handleBatch,
    onForeignPolicy = () => {},
    onState = () => {},
    backoff = DEFAULT_BACKOFF,
    batchSize = 500,
    maxQueueRecords = 100_000,
    maxLineBytes = 16 * 1024 * 1024,
    idleTimeoutMs = 90_000,
} = {}) {
    const timing = { ...DEFAULT_BACKOFF, ...backoff };
    let stopped = true;
    let controller = null;
    let loopPromise = null;
    let publishChain = Promise.resolve();
    let signer = signImpl;
    // The foreign revision that blocks publishing: nothing is posted while it is in force, so no revision is spent and no
    // count is added on every reconnection. It ends when a hello shows another list, none, or ours (`noteEcho`).
    let blocked = null;
    const sleepers = new Set();

    const state = {
        state: 'stopped',
        connected: false,
        connectedSince: null,
        lastRecordAt: null,
        lastActivityAt: null,
        recordsReceived: 0,
        badLines: 0,
        reconnects: 0,
        lastError: null,
        supported: null,
        unsupportedReason: null,
        hello: null,
        // `notApplied`: a foreign list whose revision the monitor cannot pass is in force (`foreignRevision`).
        policy: { revision: null, sentAt: null, ackedAt: null, error: null, notApplied: false, foreignRevision: null },
        processingError: null,
        throttledUntil: null,
        queued: 0,
    };

    function setState(next, extra = {}) {
        state.state = next;
        Object.assign(state, extra);
        try { onState({ ...state }); } catch { /* an observer never stops the client */ }
    }

    function recordError(error, status = null) {
        state.lastError = { code: error?.code || 'error', message: String(error?.message || error).slice(0, 300), status, at: now() };
    }

    async function loadSigner() {
        if (signer) return signer;
        const module = await import('/Agent/lib/agentAssertion.mjs');
        if (typeof module.signPrivateRouterAssertion !== 'function') throw new MonitorError('signer_unavailable', 'The private Router assertion signer is unavailable.');
        signer = module.signPrivateRouterAssertion;
        return signer;
    }

    function routerUrl() {
        const url = String(env.PLOINKY_INTERNAL_ROUTER_URL || '').replace(/\/$/, '');
        if (!url) throw new MonitorError('router_unconfigured', 'PLOINKY_INTERNAL_ROUTER_URL is required.');
        return url;
    }

    // One signed request. The assertion is new for every request: it lives 30 seconds and its id is single-use.
    async function send({ method, query = '', body = null, signal }) {
        const sign = await loadSigner();
        const bytes = body ?? Buffer.alloc(0);
        const assertion = sign({ method, path: PRIVATE_PATH, query, body: bytes, env });
        const headers = { 'ploinky-agent-assertion': assertion };
        const init = { method, headers, signal };
        if (method === 'GET') headers.accept = 'application/x-ndjson';
        else { headers['content-type'] = 'application/json'; init.body = bytes; }
        return fetchImpl(`${routerUrl()}${PRIVATE_PATH}${query}`, init);
    }

    // ----- the switch list -----

    function exhausted() {
        return new MonitorError('policy_revision_exhausted', 'The Router holds a switch list with a revision the monitor cannot pass until the Router restarts.');
    }

    async function postPolicy(signal) {
        if (blocked) throw exhausted();
        let lists = canonicalPolicy(getPolicy());
        let diskUnsupported = false;
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const revision = policyLog.floor() + 1;
            // Never a revision the Router would refuse as invalid (it must be a safe integer).
            if (!Number.isSafeInteger(revision) || revision >= Number.MAX_SAFE_INTEGER) throw exhausted();
            // Stored before it leaves: an answer that is lost never lets a revision be used twice.
            policyLog.record({ revision, ...lists, at: now() });
            const body = Buffer.from(JSON.stringify({ action: 'policy', revision, ...lists }));
            if (body.length > POLICY_BODY_MAX_BYTES) throw new MonitorError('policy_too_large', 'The switch list is larger than the Router accepts.');
            state.policy = { ...state.policy, revision, sentAt: now(), error: null };
            const response = await send({ method: 'POST', body, signal });
            const text = await boundedText(response);
            let payload = null;
            try { payload = JSON.parse(text); } catch { payload = null; }
            if (response.ok && payload?.ok === true) {
                blocked = null;
                if (lists.diskMetrics && !samePolicyLists(lists, payload.policy)) diskUnsupported = true;
                state.policy = { ...state.policy, diskUnsupported, revision: payload.policy?.revision ?? revision, ackedAt: now(), error: null, notApplied: false, foreignRevision: null };
                return { revision: payload.policy?.revision ?? revision, ...lists, ...(diskUnsupported ? { diskUnsupported } : {}) };
            }
            const code = errorCodeOf(response.status, text);
            // An older Router rejects an unknown field. Keep the exact monitoring switches and use a new
            // revision, so its successful echo is compared with the policy that was actually accepted.
            if (response.status === 400 && code === 'invalid_policy' && lists.diskMetrics) {
                lists = { off: lists.off, scanPrivateHome: lists.scanPrivateHome };
                diskUnsupported = true;
                continue;
            }
            if (response.status === 409 && code === 'stale_policy_revision') {
                // The Router holds a revision at least as large: jump above it. A list that is not one of ours is foreign.
                const current = payload?.policy;
                if (current && Number.isSafeInteger(current.revision)) {
                    const mine = policyLog.lookup(current.revision);
                    const ours = Boolean(mine) && samePolicyLists(mine, current);
                    if (!ours) onForeignPolicy({ source: 'stale-revision', policy: current });
                    // A foreign revision that leaves no room is not adopted: the monitor would be locked out for good. It
                    // publishes again once the Router restarts and holds no list (the foreign list is reported meanwhile).
                    if (!ours && current.revision > POLICY_ADOPT_MAX) {
                        blocked = { revision: current.revision };
                        state.policy = { ...state.policy, error: 'policy_revision_exhausted', notApplied: true, foreignRevision: current.revision };
                        throw exhausted();
                    }
                    policyLog.raise(current.revision);
                } else {
                    policyLog.raise(revision);
                }
                continue;
            }
            const error = new MonitorError(code, `The Router refused the switch list (${code}).`);
            state.policy = { ...state.policy, error: code };
            error.status = response.status;
            throw error;
        }
        throw new MonitorError('policy_not_accepted', 'The Router did not accept the switch list.');
    }

    // Serialized, so two changes in a row never overlap, and a change that arrives during a send is sent after it.
    function publishPolicy() {
        const run = publishChain.then(() => postPolicy(controller?.signal));
        publishChain = run.catch(() => {});
        return run;
    }

    // ----- one stream -----

    // Reads one connection to its end. Returns { records, reason }.
    async function session(cursor, outerSignal) {
        const connection = new AbortController();
        const abort = () => connection.abort();
        outerSignal.addEventListener('abort', abort, { once: true });
        const query = `?follow=1${cursor ? `&after=${cursor.epoch}.${cursor.seq}` : ''}`;
        let idleTimer = null;
        let reason = 'closed';
        let delivered = 0;
        const queue = [];
        let wake = null;
        let readerDone = false;
        const notify = () => { if (wake) { const resolve = wake; wake = null; resolve(); } };
        const armIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            if (state.supported === false) return;
            idleTimer = setTimeout(() => { reason = 'idle'; connection.abort(); }, idleTimeoutMs);
            idleTimer.unref?.();
        };
        try {
            const response = await send({ method: 'GET', query, signal: connection.signal });
            if (!response.ok || !response.body) {
                const text = await boundedText(response);
                const code = errorCodeOf(response.status, text);
                const error = new MonitorError(code, `The Router refused the stream (${code}).`);
                error.status = response.status;
                throw error;
            }
            setState('connected', { connected: true, connectedSince: now(), throttledUntil: null, lastError: null });
            state.lastActivityAt = now();
            armIdle();
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const connectionInfo = { index: 0, hello: null, sawNumbered: false };

            const readLoop = (async () => {
                let buffer = '';
                try {
                    for (;;) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        state.lastActivityAt = now();
                        buffer += decoder.decode(value, { stream: true });
                        let newline = buffer.indexOf('\n');
                        while (newline >= 0) {
                            const line = buffer.slice(0, newline);
                            buffer = buffer.slice(newline + 1);
                            newline = buffer.indexOf('\n');
                            if (!line.trim()) continue;
                            let record = null;
                            try { record = JSON.parse(line); } catch { record = null; }
                            if (!record || typeof record !== 'object' || typeof record.t !== 'string') { state.badLines += 1; continue; }
                            // The first hello and the gap that answers this subscriber's own cursor are not numbered
                            // records: their `s` is a position, not a sequence number to deduplicate against.
                            let unnumbered = false;
                            if (connectionInfo.index === 0 && record.t === 'hello') {
                                unnumbered = true;
                                connectionInfo.hello = record;
                            } else if (record.t === 'gap' && !connectionInfo.sawNumbered && connectionInfo.hello
                                && record.e === connectionInfo.hello.e && record.s === connectionInfo.hello.s) {
                                unnumbered = true;
                            } else {
                                connectionInfo.sawNumbered = true;
                            }
                            connectionInfo.index += 1;
                            if (record.t === 'hello') {
                                state.hello = { epoch: record.e ?? null, holders: Array.isArray(record.holders) ? record.holders : [], policy: record.policy ?? null, at: record.at ?? null };
                                if (unnumbered) {
                                    state.supported = record.supported !== false;
                                    state.unsupportedReason = state.supported ? null : String(record.reason || 'unsupported deployment').slice(0, 300);
                                }
                            }
                            state.recordsReceived += 1;
                            state.lastRecordAt = now();
                            queue.push({ record, unnumbered });
                            state.queued = queue.length;
                            notify();
                            if (queue.length > maxQueueRecords) {
                                // Dropped records come back through the cursor on the next connection.
                                reason = 'queue-full';
                                connection.abort();
                                return;
                            }
                        }
                        // After the records: a hello may have said that this deployment is silent on purpose.
                        armIdle();
                        // No newline for far too long: the line is not a record.
                        if (buffer.length > maxLineBytes) { reason = 'line-too-long'; connection.abort(); return; }
                    }
                } catch (error) {
                    if (!connection.signal.aborted) { reason = 'read-error'; recordError(error); }
                } finally {
                    // A partial last line (a drained or destroyed stream) is dropped: its record is replayed.
                    readerDone = true;
                    notify();
                }
            })();

            const consumeLoop = (async () => {
                let retryMs = timing.initialMs;
                for (;;) {
                    while (queue.length === 0) {
                        if (readerDone) return;
                        await new Promise((resolve) => { wake = resolve; if (queue.length > 0 || readerDone) notify(); });
                    }
                    const batch = queue.slice(0, batchSize);
                    try {
                        await handleBatch(batch);
                        queue.splice(0, batch.length);
                        state.queued = queue.length;
                        delivered += batch.length;
                        if (state.processingError) state.processingError = null;
                        retryMs = timing.initialMs;
                    } catch (error) {
                        // The batch is atomic: nothing of it was kept. It is tried again until it goes through.
                        state.processingError = { code: error?.code || 'processing_error', message: String(error?.message || error).slice(0, 300), at: now() };
                        if (stopped) return;
                        await sleepFor(retryMs);
                        retryMs = Math.min(retryMs * 2, timing.maxMs);
                    }
                }
            })();

            await Promise.all([readLoop, consumeLoop]);
        } catch (error) {
            if (!connection.signal.aborted && !outerSignal.aborted) throw error;
            if (!connection.signal.aborted) reason = 'stopped';
        } finally {
            if (idleTimer) clearTimeout(idleTimer);
            outerSignal.removeEventListener('abort', abort);
            // The caller's cap of open streams counts until the connection is gone, so it is closed here, always.
            connection.abort();
            setState('disconnected', { connected: false, queued: 0 });
        }
        return { delivered, reason };
    }

    function sleepFor(ms) {
        const signal = controller?.signal;
        const pending = sleep(ms, signal);
        sleepers.add(pending);
        return pending.finally(() => sleepers.delete(pending));
    }

    async function loop() {
        let delay = timing.initialMs;
        while (!stopped) {
            let wait = delay;
            try {
                setState('connecting');
                try {
                    await publishPolicy();
                } catch (error) {
                    // A foreign list the monitor cannot pass is in force: the stream is opened anyway, so the monitor still
                    // sees what the Router publishes under it (and its hello). Every other failure keeps "publish first".
                    if (error?.code !== 'policy_revision_exhausted') throw error;
                }
                const outcome = await session(getCursor(), controller.signal);
                if (stopped) break;
                if (outcome.delivered > 0) { delay = timing.initialMs; wait = timing.reconnectMs; } else { wait = delay; delay = Math.min(delay * 2, timing.maxMs); }
                state.reconnects += 1;
            } catch (error) {
                if (stopped) break;
                recordError(error, error?.status ?? null);
                const code = error?.code;
                if (error?.status === 429 || code === 'too_many_streams') {
                    // The Router counts a stream until its connection is gone, which it enforces within 5 seconds.
                    wait = Math.max(timing.throttledMs, delay);
                    setState('throttled', { throttledUntil: now() + wait, connected: false });
                } else if (error?.status === 401 || error?.status === 403 || code === 'caller_required') {
                    setState('unauthorized', { connected: false });
                } else if (code === 'edge_generation_changed') {
                    wait = timing.reconnectMs;
                    setState('retrying', { connected: false });
                } else {
                    setState(error?.status ? 'router-error' : 'disconnected', { connected: false });
                }
                if (wait === delay) delay = Math.min(delay * 2, timing.maxMs);
                state.reconnects += 1;
            }
            await sleepFor(wait);
        }
        setState('stopped', { connected: false });
    }

    return {
        start() {
            if (!stopped) return loopPromise;
            stopped = false;
            controller = new AbortController();
            loopPromise = loop().catch((error) => { recordError(error); setState('stopped', { connected: false }); });
            return loopPromise;
        },
        async stop() {
            stopped = true;
            controller?.abort();
            await loopPromise;
        },
        publishPolicy,
        // What a hello's policy echo means for publishing: returns true when the monitor's list should be sent now.
        noteEcho({ state: echo, revision } = {}) {
            if (echo === 'mine') {
                blocked = null;
                state.policy = { ...state.policy, notApplied: false, foreignRevision: null };
                return false;
            }
            if (echo === 'missing') { blocked = null; return true; }
            if (echo === 'foreign') {
                if (blocked && blocked.revision === revision) return false;
                blocked = null;
                return true;
            }
            return false;
        },
        status: () => ({ ...state, hello: state.hello ? { ...state.hello } : null, policy: { ...state.policy }, ageMs: state.lastRecordAt === null ? null : now() - state.lastRecordAt, now: now() }),
    };
}
