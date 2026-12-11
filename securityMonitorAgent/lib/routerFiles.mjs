// The client of the Router's `file` operation: `POST /api/edge/workspace-processes` with
// `{ action: "file", id: { pid, start, gen }, which: "exe" | "script", sha256 }` (Phase 0 results 5.4; Ploinky
// cli/server/workspaceProcesses/route.mjs, fileResponse.mjs, fileAccess.mjs).
//
// What the Router promises, and what this client does not take on trust:
//   - 200 with `Content-Length` and the header `ploinky-file-sha256`. The Router hashes what it sends, holds the last chunk
//     back until the digest is known and destroys the connection when it differs. The client hashes what it receives too, and
//     accepts the file only when the received digest equals the requested fingerprint, the header and the length is the one
//     announced. Any other end (a destroyed connection, an early end, more bytes than announced) is "scan unavailable".
//   - the file is written to a scratch file as it arrives and never held in memory; a write that takes only part of a chunk is
//     repeated, and the scratch file's size must equal the verified byte count before the file is handed on;
//   - the size limit (256 MiB executable, 16 MiB script) is enforced while reading, and refused up front from the length;
//   - the Router destroys a transfer that makes no progress for 30 seconds; this client has its own idle timer, because the
//     Router's covers its own side only;
//   - at most 4 transfers per caller are open at once; a fifth is answered 429 `too_many_files`. The connection is always
//     aborted at the end, so a failed transfer never keeps one of the slots.
//
// Authentication is the one of lib/streamClient.mjs: a private Router assertion signed per request over method, path, the
// exact query string and the exact body bytes.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import v8 from 'node:v8';
import vm from 'node:vm';

import { PRIVATE_PATH, errorCodeOf } from './streamClient.mjs';

export const SIZE_LIMITS = Object.freeze({ exe: 256 * 1024 * 1024, script: 16 * 1024 * 1024 });
export const FILE_IDLE_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
// Every chunk of a body is a separate buffer outside the JavaScript heap, and V8 frees them only after some 55 MiB of them
// have piled up (measured: 200 MiB through this client leaves 54 MiB of buffers alive at the peak, 16 MiB with a collection
// every 8 MiB). A local Router hands bytes over faster than a disk takes them, so without this a big file raises the memory
// of the process by that much before anything is released (A38: less than 64 MiB for 200 MiB).
export const COLLECT_EVERY_BYTES = 8 * 1024 * 1024;

// The garbage collector, callable without starting node with a flag; null where that is not possible.
export function findCollector() {
    try {
        if (typeof globalThis.gc === 'function') return globalThis.gc;
        v8.setFlagsFromString('--expose_gc');
        const collect = vm.runInNewContext('gc');
        return typeof collect === 'function' ? collect : null;
    } catch {
        return null;
    }
}

// `kind` is what the caller does with a refusal:
//   program      this program's file cannot be had (changed, exited, unknown): "scan unavailable", try the next program
//   off          monitoring of the agent was switched off meanwhile: forget the job, nothing to report
//   refused      the Router will not hand this file over (restricted location, too large): "could not be scanned" (for a
//                script in a private data location the caller shows that entry instead)
//   retry        the reader could not read the file (503, 504): try again a few times, then "could not be scanned"
//   busy         429 (the caller's file slots are in use), the routing generation changing, a Router that is not ready: try
//                again later; never a finding
//   unavailable  the transfer did not complete or did not verify: "scan unavailable"
//   error        a request or setup problem (bad request, refused credentials, local disk): not a statement about the file
export const OUTCOMES = Object.freeze({
    version_changed: 'program',
    unknown_program: 'program',
    monitoring_off: 'off',
    restricted_location: 'refused',
    too_large: 'refused',
    reader_unavailable: 'retry',
    read_timeout: 'retry',
    edge_generation_changed: 'busy',
    workspace_processes_unavailable: 'busy',
    too_many_files: 'busy',
    too_many_streams: 'busy',
    digest_mismatch: 'unavailable',
    header_mismatch: 'unavailable',
    short_read: 'unavailable',
    size_mismatch: 'unavailable',
    connection_lost: 'unavailable',
    idle_timeout: 'unavailable',
    invalid_request: 'error',
    request_too_large: 'error',
    scratch_full: 'busy',
    scratch_error: 'error',
    request_failed: 'error',
});

export function kindOf(outcome) {
    return OUTCOMES[outcome] ?? 'error';
}

function failure(outcome, detail = {}) {
    return { ok: false, outcome, kind: kindOf(outcome), ...detail };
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

// The refusal of a non-200 answer, by its code. The status alone is never enough: a 403 can be `restricted_location`
// (about this file) or `caller_required` (about this agent), and only the first one says anything about the program.
export function refusalOf(status, text) {
    const code = errorCodeOf(status, text);
    if (Object.hasOwn(OUTCOMES, code)) return failure(code, { status, code });
    if (status === 429) return failure('too_many_files', { status, code });
    return failure('request_failed', { status, code });
}

function validId(id) {
    return id && Number.isSafeInteger(id.pid) && id.pid >= 1 && Number.isSafeInteger(id.start) && id.start >= 0 && Number.isSafeInteger(id.gen) && id.gen >= 1;
}

export function createRouterFiles({
    env = process.env,
    fetchImpl = fetch,
    signImpl = null,
    idleMs = FILE_IDLE_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    fsImpl = fsp,
    collect = undefined,
    collectEvery = COLLECT_EVERY_BYTES,
} = {}) {
    let signer = signImpl;
    let collector = collect;

    async function loadSigner() {
        if (signer) return signer;
        const module = await import('/Agent/lib/agentAssertion.mjs');
        if (typeof module.signPrivateRouterAssertion !== 'function') throw new Error('The private Router assertion signer is unavailable.');
        signer = module.signPrivateRouterAssertion;
        return signer;
    }

    // Fetches one file into `scratch` and verifies it. Returns
    //   { ok: true, name, path, bytes, sha256 }                         the file is complete and its digest is the fingerprint
    //   { ok: false, outcome, kind, status?, code?, detail? }           nothing is left in the scratch area
    async function fetchVerified({ id, which, sha256, scratch, maxBytes = SIZE_LIMITS[which], signal = null }) {
        if (!validId(id) || (which !== 'exe' && which !== 'script') || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
            return failure('invalid_request', { detail: 'The request is malformed.' });
        }
        const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : SIZE_LIMITS[which];
        const body = Buffer.from(JSON.stringify({ action: 'file', id: { pid: id.pid, start: id.start, gen: id.gen }, which, sha256 }));
        const url = String(env.PLOINKY_INTERNAL_ROUTER_URL || '').replace(/\/$/, '');
        if (!url) return failure('request_failed', { detail: 'PLOINKY_INTERNAL_ROUTER_URL is required.' });

        const controller = new AbortController();
        const onOuterAbort = () => controller.abort();
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        let idle = null;
        let idleFired = false;
        const armIdle = () => {
            if (idle) clearTimer(idle);
            idle = setTimer(() => { idleFired = true; controller.abort(); }, idleMs);
            idle?.unref?.();
        };
        let handle = null;
        let target = null;
        let accepted = false;
        try {
            let assertion;
            try {
                const sign = await loadSigner();
                assertion = sign({ method: 'POST', path: PRIVATE_PATH, query: '', body, env });
            } catch (error) {
                return failure('request_failed', { detail: `signing failed: ${String(error?.code || error?.message || error).slice(0, 120)}` });
            }
            armIdle();
            let response;
            try {
                response = await fetchImpl(`${url}${PRIVATE_PATH}`, {
                    method: 'POST',
                    headers: { 'ploinky-agent-assertion': assertion, 'content-type': 'application/json' },
                    body,
                    signal: controller.signal,
                });
            } catch (error) {
                return failure(idleFired ? 'idle_timeout' : 'connection_lost', { detail: String(error?.code || error?.message || error).slice(0, 120) });
            }
            if (response.status !== 200) {
                const text = await boundedText(response);
                return refusalOf(response.status, text);
            }
            const declaredText = response.headers.get('content-length');
            const declared = /^\d+$/.test(declaredText ?? '') ? Number(declaredText) : Number.NaN;
            if (!Number.isSafeInteger(declared)) return failure('size_mismatch', { detail: 'The answer does not announce its length.' });
            if (declared > limit) return failure('too_large', { detail: `${declared} bytes announced, limit ${limit}` });
            const encoding = response.headers.get('content-encoding');
            if (encoding && encoding.toLowerCase() !== 'identity') return failure('size_mismatch', { detail: 'The answer is encoded.' });
            if ((response.headers.get('ploinky-file-sha256') || '').toLowerCase() !== sha256) return failure('header_mismatch', { detail: 'The digest header is not the requested fingerprint.' });
            if (!response.body) return failure('short_read', { detail: 'The answer has no body.' });

            try {
                target = await scratch.allocate(declared);
            } catch (error) {
                return failure(error?.code === 'scratch_full' ? 'scratch_full' : 'scratch_error', { detail: String(error?.message || error).slice(0, 120) });
            }
            try {
                handle = await fsImpl.open(target.path, 'wx', 0o600);
            } catch (error) {
                return failure('scratch_error', { detail: String(error?.code || 'open failed') });
            }

            const hash = crypto.createHash('sha256');
            let received = 0;
            let collectedAt = 0;
            if (collector === undefined) collector = findCollector();
            const reader = response.body.getReader();
            armIdle();
            for (;;) {
                let step;
                try {
                    step = await reader.read();
                } catch (error) {
                    return failure(idleFired ? 'idle_timeout' : 'connection_lost', { detail: String(error?.code || error?.message || error).slice(0, 120) });
                }
                if (step.done) break;
                armIdle();
                const chunk = step.value;
                received += chunk.length;
                // Enforced while reading, whatever the headers said.
                if (received > declared) return failure('size_mismatch', { detail: 'More bytes than announced.' });
                if (received > limit) return failure('too_large', { detail: `limit ${limit}` });
                hash.update(chunk);
                // A write may take only part of the chunk: repeat it until the whole chunk is on disk. A write that takes nothing
                // would loop for ever, so it is a failure of the scratch area.
                let written = 0;
                try {
                    while (written < chunk.length) {
                        const { bytesWritten } = await handle.write(chunk, written, chunk.length - written);
                        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0) return failure('scratch_error', { detail: 'A write made no progress.' });
                        written += bytesWritten;
                    }
                } catch (error) {
                    return failure('scratch_error', { detail: String(error?.code || 'write failed') });
                }
                if (collector && received - collectedAt >= collectEvery) { collectedAt = received; collector(); }
            }
            if (received !== declared) return failure('short_read', { detail: `${received} of ${declared} bytes` });
            const digest = hash.digest('hex');
            if (digest !== sha256) return failure('digest_mismatch', { detail: 'The received bytes do not have the requested fingerprint.' });
            await handle.close();
            handle = null;
            // What is on disk is what was verified: the digest above is of the bytes received, so a file of another size would be
            // scanned (and kept) as something it is not.
            let onDisk;
            try {
                onDisk = (await fsImpl.stat(target.path)).size;
            } catch (error) {
                return failure('scratch_error', { detail: String(error?.code || 'stat failed') });
            }
            if (onDisk !== received) return failure('scratch_error', { detail: `The scratch file has ${onDisk} bytes, ${received} were verified (size).` });
            accepted = true;
            return { ok: true, name: target.name, path: target.path, bytes: received, sha256: digest };
        } finally {
            if (idle) clearTimer(idle);
            signal?.removeEventListener('abort', onOuterAbort);
            // Closes the connection on every path, which gives the Router's file slot back.
            controller.abort();
            if (handle) { try { await handle.close(); } catch { /* closing */ } }
            if (!accepted && target) { try { await fsImpl.rm(target.path, { force: true }); } catch { /* the worker purges at start */ } }
        }
    }

    return { fetchVerified };
}
