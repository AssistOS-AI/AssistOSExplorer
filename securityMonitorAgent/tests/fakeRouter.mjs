// A local stand-in for the Router's /api/edge/workspace-processes, as far as the client can tell: it checks that each
// request is signed over its own method, path, query and body (and that no assertion is used twice), keeps a switch
// list with the Router's revision rule, counts open streams per caller, and lets a test script every stream.
import crypto from 'node:crypto';
import http from 'node:http';

export const PATH = '/api/edge/workspace-processes';

// The injected signer: the assertion is the description of what it signs, so the fake Router can compare it with what
// it actually received.
export function createSigner() {
    let counter = 0;
    const signed = [];
    const sign = ({ method, path, query = '', body = Buffer.alloc(0) }) => {
        counter += 1;
        const claims = { method, path, query, bodySha: crypto.createHash('sha256').update(body).digest('hex'), jti: `jti-${counter}` };
        signed.push(claims);
        return Buffer.from(JSON.stringify(claims)).toString('base64url');
    };
    return { sign, signed };
}

export async function startFakeRouter(t, { maxStreams = 4, onStream = null, onPost = null } = {}) {
    const requests = [];
    const seenJti = new Set();
    let policy = null;
    let open = 0;
    let streams = 0;
    const sockets = new Set();
    const state = {
        requests,
        get policy() { return policy; },
        set policy(value) { policy = value; },
        get open() { return open; },
        get streams() { return streams; },
        onStream,
        onPost,
        // What a test sets to change behaviour for the next request(s).
        nextPostStatus: null,
    };

    function reject(res, status, body) {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
        res.end(text);
    }

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url, 'http://x');
            const query = url.search;
            const entry = { method: req.method, path: url.pathname, query, body: body.toString('utf8'), assertion: req.headers['ploinky-agent-assertion'] };
            entry.at = performance.now();
            requests.push(entry);
            let claims = null;
            try { claims = JSON.parse(Buffer.from(String(entry.assertion || ''), 'base64url').toString('utf8')); } catch { claims = null; }
            const bodySha = crypto.createHash('sha256').update(body).digest('hex');
            if (!claims) return reject(res, 403, { ok: false, error: 'access_denied' });
            if (seenJti.has(claims.jti)) return reject(res, 401, { ok: false, error: 'replayed_assertion' });
            seenJti.add(claims.jti);
            if (claims.method !== req.method || claims.path !== url.pathname || claims.query !== query || claims.bodySha !== bodySha) {
                return reject(res, 401, { ok: false, error: 'assertion_mismatch' });
            }
            entry.claims = claims;
            if (req.method === 'POST') {
                if (state.nextPostStatus) {
                    const forced = state.nextPostStatus;
                    state.nextPostStatus = null;
                    return reject(res, forced.status, forced.body);
                }
                let input = null;
                try { input = JSON.parse(entry.body); } catch { input = null; }
                if (!input || input.action !== 'policy' || !Number.isSafeInteger(input.revision)) return reject(res, 400, { ok: false, code: 'invalid_policy' });
                if (policy && input.revision <= policy.revision) return reject(res, 409, { ok: false, code: 'stale_policy_revision', policy });
                policy = { revision: input.revision, off: [...input.off], scanPrivateHome: [...(input.scanPrivateHome || [])], setBy: 'agent:AchillesIDE/securityMonitorAgent', at: Date.now() };
                state.onPost?.(entry, state);
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, policy }));
            }
            if (req.method === 'GET') {
                if (open >= maxStreams) return reject(res, 429, { ok: false, code: 'too_many_streams' });
                open += 1;
                streams += 1;
                const index = streams;
                res.once('close', () => { open -= 1; });
                res.writeHead(200, { 'content-type': 'application/x-ndjson' });
                const cursor = /^\?follow=1&after=([0-9a-f]+)\.(\d+)$/.exec(query);
                const stream = {
                    index, cursor: cursor ? { epoch: cursor[1], seq: Number(cursor[2]) } : null, res,
                    send: (...records) => { for (const record of records) res.write(`${JSON.stringify(record)}\n`); },
                    raw: (text) => res.write(text),
                    end: () => res.end(),
                    destroy: () => res.destroy(),
                    get closed() { return res.destroyed || res.writableEnded; },
                };
                state.onStream?.(stream, state);
                return undefined;
            }
            return reject(res, 400, { error: 'WORKSPACE_PROCESSES_REQUEST_INVALID' });
        });
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.env = { PLOINKY_INTERNAL_ROUTER_URL: state.url };
    return state;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate, { timeoutMs = 3000, label = 'condition' } = {}) {
    const started = Date.now();
    for (;;) {
        if (predicate()) return;
        if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
        await sleep(5);
    }
}
