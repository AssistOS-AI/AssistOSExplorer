export async function readCodingSessionsReadiness({ fetchImpl = globalThis.fetch, signal } = {}) {
    try {
        const response = await fetchImpl('/webtty/coding-sessions/readiness', {
            credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
        });
        if (!response.ok) return { ready: false, denied: response.status === 401 || response.status === 403, message: 'Coding-session services are unavailable.' };
        const result = await response.json();
        return { ready: result.ok === true && result.ready === true, message: result.message || 'Waiting for coding-session services…' };
    } catch { return { ready: false, message: 'Waiting for coding-session services…' }; }
}

// A presenter owns the transport; menu watchers own only their subscription and timer.
export function createCodingSessionsReadinessMonitor({ allowed = () => true, read = readCodingSessionsReadiness,
    schedule = setTimeout, cancel = clearTimeout } = {}) {
    let disposed = false, pending = null, controller = null, timer = null, subscription = null;
    const unavailable = () => ({ ready: false });
    const canRead = () => !disposed && allowed();
    const readShared = async () => {
        if (!canRead()) return unavailable();
        if (!pending) {
            controller = new AbortController();
            const currentController = controller;
            let operation;
            try { operation = Promise.resolve(read({ signal: currentController.signal })).catch(() => unavailable()); }
            catch { operation = Promise.resolve(unavailable()); }
            pending = operation;
            operation.finally(() => {
                if (pending === operation) { pending = null; controller = null; }
            });
        }
        const result = await pending;
        return canRead() ? result : unavailable();
    };
    const detach = token => {
        if (subscription !== token) return;
        subscription = null;
        if (timer !== null) { cancel(timer); timer = null; }
    };
    return {
        read: readShared,
        watch(onChange) {
            if (subscription) detach(subscription);
            if (!canRead()) return () => {};
            const token = {};
            subscription = token;
            const check = async () => {
                if (subscription !== token || !canRead()) return;
                timer = null;
                // Keep denial distinct from ordinary unavailability so it cannot rearm polling.
                const result = await readShared();
                if (subscription !== token || !canRead()) return;
                if (result.denied) {
                    detach(token);
                    onChange({ ...result, ready: false });
                    return;
                }
                onChange(result);
                if (subscription === token && canRead()) timer = schedule(check, result.ready ? 15000 : 2000);
            };
            void check();
            return () => detach(token);
        },
        dispose() {
            disposed = true;
            if (subscription) detach(subscription);
            controller?.abort();
        },
    };
}
