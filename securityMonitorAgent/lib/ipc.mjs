// The local socket between the core process (the only one that opens the database) and the processes that need it: the
// per-call tool scripts and the scanner (and the notifier, when e-mail alerts are enabled again). Newline-delimited JSON, one request per connection:
//   request { id, op, args, actor, secret }   answer { id, ok: true, result } or { id, ok: false, error: { code, message } }
// The socket lives in a container-local directory that the supervisor creates (owner-only), not in the shared private
// home: the Box's shared file system has broken socket semantics on macOS. The secrets are minted by the supervisor for
// each run and reach the processes through the environment, as csvMailAgent's runtime does.
//
// Two caller classes, two secrets (server/supervisor.mjs): the administrator secret goes only to the AgentServer (and so
// to the per-call tool scripts), the internal secret only to the scanner (which parses hostile files) and, if it is enabled again, the notifier.
// The server tells the class of a caller only from the secret that matched, never from anything in the message, and the
// core admits the administrator class only to `security_monitor_*` operations (with the administrator check of
// lib/admin.mjs) and the internal class only to the other operations. Every client reads its one secret from
// SECURITY_MONITOR_IPC_SECRET; the core reads both from their own variables.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

import { MonitorError, publicError } from './errors.mjs';

export const IPC_SOCKET_ENV = 'SECURITY_MONITOR_IPC_SOCKET';
export const IPC_SECRET_ENV = 'SECURITY_MONITOR_IPC_SECRET';
export const IPC_ADMIN_SECRET_ENV = 'SECURITY_MONITOR_IPC_ADMIN_SECRET';
export const IPC_INTERNAL_SECRET_ENV = 'SECURITY_MONITOR_IPC_INTERNAL_SECRET';
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_REPLY_BYTES = 24 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

function digest(value) {
    return crypto.createHash('sha256').update(String(value)).digest();
}

function sameSecret(given, expected) {
    if (typeof given !== 'string' || typeof expected !== 'string' || expected === '') return false;
    return crypto.timingSafeEqual(digest(given), digest(expected));
}

// `secrets` maps a caller class to its secret; `dispatch` receives the class that matched as `access`. A single `secret`
// is the class `default` (a server with one kind of caller).
export async function startIpcServer({ path: socketPath, secret, secrets, dispatch, maxRequestBytes = MAX_REQUEST_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    const classes = Object.entries(secrets ?? (secret ? { default: secret } : {})).filter(([, value]) => typeof value === 'string' && value !== '');
    if (!classes.length) throw new Error('The IPC secret is required.');
    if (new Set(classes.map(([, value]) => value)).size !== classes.length) throw new Error('The IPC secrets of the caller classes must be distinct.');
    // Every secret is compared, so the time taken does not say which class came close.
    const classOf = (given) => {
        let found = null;
        for (const [name, value] of classes) if (sameSecret(given, value) && found === null) found = name;
        return found;
    };
    await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await fs.chmod(path.dirname(socketPath), 0o700);
    await fs.rm(socketPath, { force: true });
    let draining = false;
    const sockets = new Set();
    const active = new Set();
    const server = net.createServer((socket) => {
        if (draining) { socket.destroy(); return; }
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.setEncoding('utf8');
        socket.setTimeout(timeoutMs, () => socket.destroy());
        let bytes = 0;
        let body = '';
        let received = false;
        socket.on('data', (chunk) => {
            if (received) return;
            bytes += Buffer.byteLength(chunk);
            if (bytes > maxRequestBytes) { socket.destroy(); return; }
            body += chunk;
            const newline = body.indexOf('\n');
            if (newline < 0) return;
            received = true;
            const work = (async () => {
                let id = null;
                const answer = (value) => { if (!socket.destroyed) socket.end(`${JSON.stringify({ id, ...value })}\n`); };
                try {
                    let message;
                    try { message = JSON.parse(body.slice(0, newline)); } catch { throw new MonitorError('bad_request', 'The request is not valid JSON.'); }
                    id = message && typeof message === 'object' ? (message.id ?? null) : null;
                    const access = message && typeof message === 'object' ? classOf(message.secret) : null;
                    if (!access) throw new MonitorError('access_denied', 'Runtime access denied.');
                    if (typeof message.op !== 'string' || message.op === '') throw new MonitorError('bad_request', 'The request names no operation.');
                    const result = await dispatch({ id, op: message.op, args: message.args ?? {}, actor: message.actor ?? null, access });
                    answer({ ok: true, result: result === undefined ? null : result });
                } catch (error) {
                    answer({ ok: false, error: publicError(error) });
                }
            })();
            active.add(work);
            void work.finally(() => active.delete(work));
        });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    let closing = null;
    return {
        path: socketPath,
        close() {
            if (closing) return closing;
            draining = true;
            const closed = new Promise((resolve) => server.close(() => resolve()));
            // A connection that has not sent its request is of no further use; admitted ones finish.
            for (const socket of sockets) if (!socket.readableEnded && socket.bytesRead === 0) socket.destroy();
            closing = Promise.allSettled([closed, ...active]).then(() => fs.rm(socketPath, { force: true }));
            return closing;
        },
    };
}

export function callIpc(socketPath, request, { secret, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let bytes = 0;
        let body = '';
        let settled = false;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            if (error) reject(error); else resolve(value);
        };
        socket.setEncoding('utf8');
        socket.setTimeout(timeoutMs, () => finish(new MonitorError('ipc_timeout', 'The Security Monitor core did not answer in time.')));
        socket.on('error', (error) => finish(new MonitorError('core_unavailable', `The Security Monitor core is not reachable (${error.code || 'error'}).`)));
        socket.on('connect', () => socket.write(`${JSON.stringify({ ...request, secret })}\n`));
        socket.on('data', (chunk) => {
            bytes += Buffer.byteLength(chunk);
            if (bytes > MAX_REPLY_BYTES) { finish(new MonitorError('reply_too_large', 'The answer is too large.')); return; }
            body += chunk;
            const newline = body.indexOf('\n');
            if (newline < 0) return;
            try { finish(null, JSON.parse(body.slice(0, newline))); } catch { finish(new MonitorError('bad_reply', 'The answer is not valid JSON.')); }
        });
        socket.on('end', () => { if (!body.includes('\n')) finish(new MonitorError('core_unavailable', 'The Security Monitor core closed the connection.')); });
    });
}

// A client for one kind of caller. `actor` is what the core is told about the caller: a verified administrator for a tool
// call, or `{ kind: 'internal', name }` for the scanner (or the notifier). Errors thrown carry the code the core sent.
export function createIpcClient({ actor = null, socketPath, secret, env = process.env, timeoutMs } = {}) {
    const target = socketPath || env[IPC_SOCKET_ENV];
    const key = secret || env[IPC_SECRET_ENV];
    if (!target || !key) throw new MonitorError('core_unavailable', 'The Security Monitor socket is not configured.');
    let counter = 0;
    return {
        async call(op, args = {}, { actor: callActor = actor } = {}) {
            counter += 1;
            const reply = await callIpc(target, { id: `${process.pid}-${counter}`, op, args, actor: callActor }, { secret: key, timeoutMs });
            if (!reply.ok) throw new MonitorError(reply.error?.code || 'internal_error', reply.error?.message || 'The request failed.');
            return reply.result;
        },
        close() {},
    };
}
