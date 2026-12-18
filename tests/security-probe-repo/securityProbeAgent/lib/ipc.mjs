import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

import { ProbeError, publicError } from './errors.mjs';

export const IPC_SOCKET_ENV = 'SECURITY_PROBE_IPC_SOCKET';
export const IPC_SECRET_ENV = 'SECURITY_PROBE_IPC_SECRET';
export const IPC_ADMIN_SECRET_ENV = 'SECURITY_PROBE_IPC_ADMIN_SECRET';
export const IPC_LIFECYCLE_SECRET_ENV = 'SECURITY_PROBE_IPC_LIFECYCLE_SECRET';
export const SUPERVISOR_SOCKET_ENV = 'SECURITY_PROBE_SUPERVISOR_SOCKET';
export const SUPERVISOR_SECRET_ENV = 'SECURITY_PROBE_SUPERVISOR_SECRET';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function digest(value) {
    return crypto.createHash('sha256').update(String(value)).digest();
}

export function sameSecret(given, expected) {
    if (typeof given !== 'string' || typeof expected !== 'string' || expected === '') return false;
    return crypto.timingSafeEqual(digest(given), digest(expected));
}

export async function startIpcServer({
    path: socketPath,
    secret,
    secrets,
    dispatch,
    maxRequestBytes = MAX_REQUEST_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
    const entries = Object.entries(secrets ?? (secret ? { default: secret } : {}));
    const classes = entries.filter(([, value]) => typeof value === 'string' && value !== '');
    if (!classes.length || classes.length !== entries.length) {
        throw new Error('All IPC caller class secrets are required and must be non-empty.');
    }
    if (new Set(classes.map(([, value]) => value)).size !== classes.length) {
        throw new Error('IPC secrets of distinct caller classes must be distinct.');
    }
    // Always compare against every configured class so timing does not leak class ordering.
    const classOf = (given) => {
        let matched = null;
        for (const [name, expected] of classes) {
            const ok = sameSecret(given, expected);
            if (ok && matched === null) matched = name;
        }
        return matched;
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
                    try {
                        message = JSON.parse(body.slice(0, newline));
                    } catch {
                        throw new ProbeError('bad_request', 'The request is not valid JSON.');
                    }
                    id = message && typeof message === 'object' ? (message.id ?? null) : null;
                    const access = message && typeof message === 'object' ? classOf(message.secret) : null;
                    if (!access) throw new ProbeError('access_denied', 'Runtime IPC access denied.');
                    if (typeof message.op !== 'string' || message.op === '') {
                        throw new ProbeError('bad_request', 'The request names no operation.');
                    }
                    const result = await dispatch({
                        id,
                        op: message.op,
                        args: message.args ?? {},
                        actor: message.actor ?? null,
                        access,
                        meta: {
                            runId: message.runId ?? null,
                            generation: message.generation ?? null,
                            sequence: message.sequence ?? null,
                        },
                    });
                    answer({ ok: true, result: result === undefined ? null : result });
                } catch (error) {
                    answer({ ok: false, error: publicError(error) });
                }
            })();
            active.add(work);
            void work.finally(() => active.delete(work));
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
    });

    let closing = null;
    return {
        path: socketPath,
        close() {
            if (closing) return closing;
            draining = true;
            const closed = new Promise((resolve) => server.close(() => resolve()));
            for (const socket of sockets) {
                if (!socket.readableEnded && socket.bytesRead === 0) socket.destroy();
            }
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
        socket.setTimeout(timeoutMs, () => finish(new ProbeError('ipc_timeout', 'The Security Probe IPC target did not answer in time.')));
        socket.on('error', (error) => finish(new ProbeError('runner_unavailable', `The Security Probe IPC target is not reachable (${error.code || 'error'}).`)));
        socket.on('connect', () => socket.write(`${JSON.stringify({ ...request, secret })}\n`));
        socket.on('data', (chunk) => {
            bytes += Buffer.byteLength(chunk);
            if (bytes > MAX_REPLY_BYTES) { finish(new ProbeError('reply_too_large', 'The IPC reply is too large.')); return; }
            body += chunk;
            const newline = body.indexOf('\n');
            if (newline < 0) return;
            try {
                finish(null, JSON.parse(body.slice(0, newline)));
            } catch {
                finish(new ProbeError('bad_reply', 'The IPC reply is not valid JSON.'));
            }
        });
        socket.on('end', () => {
            if (!body.includes('\n')) finish(new ProbeError('runner_unavailable', 'The Security Probe IPC target closed the connection.'));
        });
    });
}

export function createIpcClient({
    actor = null,
    socketPath,
    secret,
    env = process.env,
    timeoutMs,
    generation = null,
} = {}) {
    const target = socketPath || env[IPC_SOCKET_ENV];
    const key = secret || env[IPC_SECRET_ENV];
    if (!target || !key) throw new ProbeError('runner_unavailable', 'The Security Probe IPC socket is not configured.');
    let counter = 0;
    return {
        async call(op, args = {}, { actor: callActor = actor, runId = null, timeoutMs: callTimeout = timeoutMs } = {}) {
            counter += 1;
            const reply = await callIpc(target, {
                id: `${process.pid}-${counter}`,
                op,
                args,
                actor: callActor,
                runId,
                generation,
                sequence: counter,
            }, { secret: key, timeoutMs: callTimeout });
            if (!reply.ok) {
                throw new ProbeError(reply.error?.code || 'internal_error', reply.error?.message || 'The request failed.');
            }
            return reply.result;
        },
        close() {},
    };
}
