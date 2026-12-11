// Helpers of the scanner tests: a local HTTP server that plays the Router's `file` operation, byte generators and a stand-in
// for the scanner binary.
//
// The server hands bytes over through Ploinky's real `fileResponse.mjs` (`sendFile`) when that file can be imported from
// PLOINKY_ROOT (read only; it imports nothing but node:crypto), so the client is tested against the code that will serve it.
// When the file is not there it falls back to `fakeSendFile`, a faithful copy built from the contract of Phase 0 results 5.4
// (held-back last chunk, connection destroyed on a digest or length mismatch, idle limit). `FILE_RESPONSE.real` says which.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { MARKER_STRING } from '../lib/yara.mjs';

export { MARKER_STRING };
// PLOINKY_ROOT, else the Ploinky checkout beside this repository (the convention of tests/helpers/sibling-roots.mjs).
export const PLOINKY_ROOT = process.env.PLOINKY_ROOT || path.resolve(import.meta.dirname, '..', '..', '..', 'ploinky');
const PRIVATE_PATH = '/api/edge/workspace-processes';
const MAX_FILES_PER_CALLER = 4;

export function fakeSendFile(res, { stream, size }, sha256, { idleMs, scheduler, authorized }) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store', 'ploinky-file-sha256': sha256 });
    const hash = createHash('sha256');
    let held = null;
    let total = 0;
    let done = false;
    let idle = null;
    const stopIdle = () => { if (idle) { scheduler.clearTimeout(idle); idle = null; } };
    const fail = () => { stopIdle(); done = true; stream.destroy(); res.destroy(); };
    const progress = () => {
        stopIdle();
        if (res.destroyed || res.writableFinished) return;
        idle = scheduler.setTimeout(fail, idleMs);
        idle?.unref?.();
    };
    res.once('close', () => { stopIdle(); if (!res.writableFinished) fail(); else stream.destroy(); });
    res.once('finish', stopIdle);
    res.on('drain', progress);
    stream.on('data', (chunk) => {
        if (done) return;
        if (!authorized()) { fail(); return; }
        progress();
        total += chunk.length;
        if (total > size) { fail(); return; }
        hash.update(chunk);
        const previous = held;
        held = chunk;
        if (previous && !res.write(previous)) {
            stream.pause();
            res.once('drain', () => { if (!done && authorized()) stream.resume(); else if (!done) fail(); });
        }
    });
    stream.once('end', () => {
        if (done) return;
        if (!authorized() || total !== size || hash.digest('hex') !== sha256) { fail(); return; }
        done = true;
        progress();
        res.end(held || undefined);
    });
    stream.once('error', () => { if (!done) fail(); });
    stream.once('close', () => { if (!done) fail(); });
    progress();
}

async function loadFileResponse() {
    if (process.env.SCANNER_TEST_FAKE_SENDFILE === '1') return { sendFile: fakeSendFile, real: false };
    try {
        const file = path.join(PLOINKY_ROOT, 'cli/server/workspaceProcesses/fileResponse.mjs');
        await fs.access(file);
        const module = await import(pathToFileURL(file).href);
        if (typeof module.sendFile === 'function') return { sendFile: module.sendFile, real: true, file };
    } catch { /* fall back */ }
    return { sendFile: fakeSendFile, real: false };
}

export const FILE_RESPONSE = await loadFileResponse();

// ----- bytes -----

export function sha256Of(bufferOrString) {
    return createHash('sha256').update(bufferOrString).digest('hex');
}

// Deterministic content of `size` bytes in `chunk`-sized pieces. Every chunk is a new Buffer: the real sendFile keeps a
// reference to the last one, so a reused buffer would change the bytes it still holds.
export function* patternChunks(size, { chunk = 64 * 1024, seed = 1 } = {}) {
    let produced = 0;
    let n = 0;
    while (produced < size) {
        const length = Math.min(chunk, size - produced);
        const buffer = Buffer.alloc(length);
        const base = (seed * 131 + n) & 255;
        for (let i = 0; i < length; i += 4096) buffer[i] = (base + (i >> 12)) & 255;
        buffer.writeUInt32LE((n * 2654435761 + seed) >>> 0, 0);
        yield buffer;
        produced += length;
        n += 1;
    }
}

export function digestOfPattern(size, options) {
    const hash = createHash('sha256');
    for (const chunk of patternChunks(size, options)) hash.update(chunk);
    return hash.digest('hex');
}

export function fileEntry(bytes, extra = {}) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return { sha256: sha256Of(buffer), size: buffer.length, stream: () => Readable.from([buffer]), ...extra };
}

export function patternEntry(size, options = {}, extra = {}) {
    return { sha256: digestOfPattern(size, options), size, stream: () => Readable.from(patternChunks(size, options)), ...extra };
}

// ----- the Router's file operation -----

export const keyOf = (id, which) => `${id.pid}:${id.start}:${id.gen}:${which}`;

// `entries`: Map key -> { sha256, size, stream(), refusal?, behavior?, serve? }. An entry with `refusal` answers
// { status, shape: 'code' | 'error' | 'ok-error' | 'text', code }. An entry with `serve(req, res, entry, request)` answers by itself.
// Anything else is handed over by sendFile with the sha256 the client asked for, as the real route does.
export async function startFileServer(t, { entries = new Map(), idleMs = 30_000, maxFiles = MAX_FILES_PER_CALLER, onRequest = null } = {}) {
    const requests = [];
    const state = { entries, requests, open: 0, maxOpen: 0, refusedForSlots: 0, malformed: 0 };
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks);
            const assertion = req.headers['ploinky-agent-assertion'];
            let claims = null;
            try { claims = JSON.parse(Buffer.from(String(assertion || ''), 'base64url').toString('utf8')); } catch { claims = null; }
            const entry = { method: req.method, path: new URL(req.url, 'http://x').pathname, query: new URL(req.url, 'http://x').search, body: raw.toString('utf8'), claims };
            requests.push(entry);
            onRequest?.(entry);
            const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
            if (!claims || claims.method !== 'POST' || claims.path !== PRIVATE_PATH || claims.query !== '' || claims.bodySha !== sha256Of(raw)) {
                state.malformed += 1;
                return json(403, { ok: false, error: 'access_denied' });
            }
            let input = null;
            try { input = JSON.parse(raw.toString('utf8')); } catch { input = null; }
            const keys = input && typeof input === 'object' ? Object.keys(input).sort().join(',') : '';
            if (keys !== 'action,id,sha256,which' || input.action !== 'file') return json(400, { ok: false, code: 'invalid_request' });
            if (state.open >= maxFiles) { state.refusedForSlots += 1; return json(429, { ok: false, code: 'too_many_files' }); }
            const target = entries.get(keyOf(input.id, input.which));
            if (!target) return json(404, { ok: false, code: 'unknown_program' });
            if (target.refusal) {
                const { status, shape = 'code', code } = target.refusal;
                if (shape === 'text') { res.writeHead(status, { 'content-type': 'text/plain' }); return res.end(`failure ${code}`); }
                if (shape === 'error') return json(status, { error: code });
                if (shape === 'ok-error') return json(status, { ok: false, error: code });
                return json(status, { ok: false, code });
            }
            state.open += 1;
            state.maxOpen = Math.max(state.maxOpen, state.open);
            let released = false;
            const release = () => { if (!released) { released = true; state.open -= 1; } };
            res.once('close', release);
            if (typeof target.serve === 'function') { target.serve(req, res, target, input); return; }
            FILE_RESPONSE.sendFile(res, { stream: target.stream(), size: target.size }, input.sha256, {
                idleMs, scheduler: { setTimeout, clearTimeout }, authorized: () => true,
            });
        });
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
    });
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.env = { PLOINKY_INTERNAL_ROUTER_URL: state.url };
    return state;
}

// The signer of the tests: the assertion names what it signs, so the server can compare it with what it received.
export function createSigner() {
    let counter = 0;
    const signed = [];
    const sign = ({ method, path: signedPath, query = '', body = Buffer.alloc(0) }) => {
        counter += 1;
        const claims = { method, path: signedPath, query, bodySha: sha256Of(body), jti: `jti-${counter}` };
        signed.push(claims);
        return Buffer.from(JSON.stringify(claims)).toString('base64url');
    };
    return { sign, signed };
}

// Which of the markers occur in the file, read in pieces (a test file can be 200 MiB).
async function findMarkers(target, markers) {
    const found = new Set();
    const needles = markers.map((marker) => Buffer.from(marker, 'latin1'));
    const keep = Math.max(0, ...needles.map((needle) => needle.length)) - 1;
    const handle = await fs.open(target, 'r');
    try {
        // One reusable buffer: the stand-in must not add garbage of its own to what the memory test measures.
        const window = Buffer.alloc(1024 * 1024 + keep);
        let carried = 0;
        for (;;) {
            const { bytesRead } = await handle.read(window, carried, 1024 * 1024, null);
            if (bytesRead === 0) break;
            const length = carried + bytesRead;
            needles.forEach((needle, index) => { if (window.indexOf(needle) !== -1 && window.indexOf(needle) < length) found.add(markers[index]); });
            carried = Math.min(keep, length);
            window.copy(window, 0, length - carried, length);
        }
    } finally {
        await handle.close();
    }
    return found;
}

// ----- a stand-in for the YARA runner (the worker and the integration tests) -----

// Same surface as createYara(): check() and scanFile(). A file that contains a marker is a match; the author and licence
// are those of the real marker rule's index entry.
export function fakeYara({ available = true, reason = '', ruleSetVersion = 'forge-test:aaaa', markers = [MARKER_STRING], yaraVersion = 'yara-x-cli 1.25.0', fail = null } = {}) {
    const state = { available, reason, ruleSetVersion, markers: [...markers], scans: [], fail };
    return {
        state,
        async check() {
            return state.available
                ? { available: true, reason: '', ruleSetVersion: state.ruleSetVersion, yaraVersion }
                : { available: false, reason: state.reason || 'The scanner is not installed.' };
        },
        async scanFile(target) {
            state.scans.push(target);
            if (!state.available) return { ok: false, reason: 'unavailable', detail: state.reason };
            if (state.fail) return { ok: false, reason: state.fail, detail: 'forced failure' };
            let stat;
            try { stat = await fs.lstat(target); } catch { return { ok: false, reason: 'missing_target', detail: 'The target does not exist.' }; }
            if (!stat.isFile()) return { ok: false, reason: 'not_a_file', detail: 'not a regular file' };
            const found = await findMarkers(target, state.markers);
            const matches = state.markers.filter((marker) => found.has(marker)).map((marker) => ({
                namespace: 'secmon_test', rule: marker === MARKER_STRING ? 'secmon_test_marker' : `rule_${marker.slice(0, 8)}`, tags: ['test_only'],
                author: 'container-image-builds', license: 'test-only', ruleLicense: 'test-only', licenseFile: null, set: 'security-monitor image test rule', indexed: true,
            }));
            return { ok: true, matches, ruleSetVersion: state.ruleSetVersion, durationMs: 1 };
        },
        ruleSetVersion: () => state.ruleSetVersion,
    };
}
