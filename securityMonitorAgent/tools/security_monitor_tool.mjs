#!/usr/bin/env node
// The dispatcher of every Security Monitor tool. It never opens the database or a settings file: it checks that the
// caller is an administrator and forwards the request to the core process over the local socket.
//
// The AgentServer verifies the Router's invocation token and places the verified grant in `metadata.invocation` of the
// envelope on stdin (Agent/server/AgentServer.mjs, `requireVerifiedInvocation`). This script turns the grant into
// authentication info with Agent/lib/invocation-auth.mjs and refuses, before any other work, a caller that is not a
// user with the admin role and without the guest role (lib/admin.mjs).
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { actorForIpc, assertAdministrator } from '../lib/admin.mjs';
import { publicError, fail } from '../lib/errors.mjs';
import { createIpcClient } from '../lib/ipc.mjs';

const MAX_INPUT_BYTES = 6_000_000;
const TOOL_NAME = /^security_monitor_[a-z0-9_]{1,64}$/;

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

async function authInfoFrom(envelope, name, env) {
    const invocation = envelope?.metadata?.invocation;
    if (!invocation || typeof invocation !== 'object' || invocation.tool !== name) {
        throw fail('access_denied', 'Access denied: a verified tool invocation is required.');
    }
    const modulePath = env.PLOINKY_INVOCATION_AUTH_MODULE || '/Agent/lib/invocation-auth.mjs';
    const { authInfoFromInvocation } = await import(modulePath);
    return authInfoFromInvocation(invocation, { invocationToken: envelope?.metadata?.invocationToken || '' });
}

function inputOf(envelope) {
    const input = envelope.input ?? envelope.arguments;
    return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

// A worker can serve different administrators in succession. Identity, arguments and connection belong to this call only.
export async function dispatchSecurityMonitorTool(name, envelope, env = process.env) {
    if (!TOOL_NAME.test(name)) throw fail('bad_request', 'Unsupported Security Monitor tool.');
    const authInfo = await authInfoFrom(envelope, name, env);
    assertAdministrator(authInfo);
    if (Buffer.byteLength(JSON.stringify(envelope)) > MAX_INPUT_BYTES) throw fail('bad_request', 'The tool request is too large.');
    const client = createIpcClient({ actor: actorForIpc(authInfo), env });
    const result = await client.call(name, inputOf(envelope));
    return { ok: true, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }) };
}

export function failureOf(error) {
    const failure = publicError(error);
    return { ok: false, error: failure.code, message: failure.message };
}

export function isToolEntrypoint(url) {
    try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url); }
    catch { return false; }
}

if (isToolEntrypoint(import.meta.url)) {
    try {
        const name = String(process.env.TOOL_NAME || '');
        if (!TOOL_NAME.test(name)) throw fail('bad_request', 'Unsupported Security Monitor tool.');
        const result = await dispatchSecurityMonitorTool(name, await readEnvelope());
        process.stdout.write(JSON.stringify(result));
    } catch (error) {
        process.stdout.write(JSON.stringify(failureOf(error)));
        process.exitCode = 1;
    }
}
