#!/usr/bin/env node
import fs, { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { actorForIpc, assertAdministrator } from '../lib/admin.mjs';
import { fail, publicError } from '../lib/errors.mjs';
import {
    callIpc,
    createIpcClient,
    SUPERVISOR_SECRET_ENV,
    SUPERVISOR_SOCKET_ENV,
} from '../lib/ipc.mjs';
import { assertToolAllowedInMode } from '../lib/mode.mjs';

const MAX_INPUT_BYTES = 2_000_000;

export const ALLOWED_PROBE_TOOLS = Object.freeze([
    'security_probe_status',
    'security_probe_catalog',
    'security_probe_history',
    'security_probe_run_start',
    'security_probe_suite_start',
    'security_probe_run_admit',
    'security_probe_run_heartbeat',
    'security_probe_run_evaluate',
    'security_probe_stop_all',
    'security_probe_journal_begin',
    'security_probe_journal_mark',
    'security_probe_reconcile',
]);

const ALLOWED_TOOL_SET = new Set(ALLOWED_PROBE_TOOLS);
const FALLBACK_CODES = new Set(['runner_unavailable', 'ipc_timeout']);

async function readEnvelope() {
    if (process.stdin.isTTY) return {};
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > MAX_INPUT_BYTES) throw fail('bad_request', 'The tool request is too large.');
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    const envelope = JSON.parse(text);
    return envelope && typeof envelope === 'object' ? envelope : {};
}

async function authInfoFrom(envelope, name, env, authInfoFromInvocationImpl = null) {
    const invocation = envelope?.metadata?.invocation;
    if (!invocation || typeof invocation !== 'object' || invocation.tool !== name) {
        throw fail('access_denied', 'Access denied: a verified tool invocation is required.');
    }
    if (typeof authInfoFromInvocationImpl === 'function') {
        return authInfoFromInvocationImpl(invocation, { invocationToken: envelope?.metadata?.invocationToken || '' });
    }
    const modulePath = env.PLOINKY_INVOCATION_AUTH_MODULE || '/Agent/lib/invocation-auth.mjs';
    if (!fs.existsSync(modulePath)) {
        throw fail('access_denied', 'Access denied: invocation auth module is unavailable.');
    }
    const { authInfoFromInvocation } = await import(pathToFileURL(modulePath).href);
    return authInfoFromInvocation(invocation, { invocationToken: envelope?.metadata?.invocationToken || '' });
}

function inputOf(envelope) {
    const input = envelope?.input ?? envelope?.arguments;
    return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

/**
 * Dispatch a verified Security Probe MCP tool request.
 * Rebuilds identity per call, checks workspace mode before IPC, and restricts
 * supervisor emergency fallback strictly to `security_probe_stop_all`.
 */
export async function dispatchSecurityProbeTool(
    name,
    envelope,
    env = process.env,
    { authInfoFromInvocationImpl = null } = {},
) {
    if (!ALLOWED_TOOL_SET.has(name)) {
        throw fail('bad_request', 'Unsupported Security Probe tool.');
    }
    const authInfo = await authInfoFrom(envelope, name, env, authInfoFromInvocationImpl);
    assertAdministrator(authInfo, name);
    assertToolAllowedInMode(name, env);

    const serializedSize = Buffer.byteLength(JSON.stringify(envelope ?? {}));
    if (serializedSize > MAX_INPUT_BYTES) {
        throw fail('bad_request', 'The tool request is too large.');
    }

    const actor = actorForIpc(authInfo);
    const args = inputOf(envelope);

    try {
        const client = createIpcClient({ actor, env });
        const result = await client.call(name, args);
        return {
            ok: true,
            ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }),
        };
    } catch (error) {
        const supervisorSocket = env[SUPERVISOR_SOCKET_ENV];
        const supervisorSecret = env[SUPERVISOR_SECRET_ENV];
        if (
            name === 'security_probe_stop_all'
            && FALLBACK_CODES.has(error?.code)
            && supervisorSocket
            && supervisorSecret
        ) {
            const reply = await callIpc(supervisorSocket, {
                id: `emergency-${process.pid}-${Date.now()}`,
                op: 'security_probe_stop_all',
                args,
                actor,
            }, { secret: supervisorSecret, timeoutMs: 10_000 });
            if (!reply.ok) {
                throw fail(reply.error?.code || 'emergency_stop_failed', reply.error?.message || 'Supervisor emergency stop failed.');
            }
            return {
                ok: true,
                emergencyFallback: true,
                ...(reply.result && typeof reply.result === 'object' ? reply.result : { result: reply.result }),
            };
        }
        throw error;
    }
}

export function failureOf(error) {
    const failure = publicError(error);
    return { ok: false, error: failure.code, message: failure.message };
}

export function isToolEntrypoint(url) {
    try {
        return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);
    } catch {
        return false;
    }
}

if (isToolEntrypoint(import.meta.url)) {
    try {
        const name = String(process.env.TOOL_NAME || '');
        if (!ALLOWED_TOOL_SET.has(name)) {
            throw fail('bad_request', 'Unsupported Security Probe tool.');
        }
        const result = await dispatchSecurityProbeTool(name, await readEnvelope());
        process.stdout.write(JSON.stringify(result));
    } catch (error) {
        process.stdout.write(JSON.stringify(failureOf(error)));
        process.exitCode = 1;
    }
}
