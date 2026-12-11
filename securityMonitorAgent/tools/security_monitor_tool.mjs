#!/usr/bin/env node
// The dispatcher of every Security Monitor tool. It never opens the database or a settings file: it checks that the
// caller is an administrator and forwards the request to the core process over the local socket.
//
// The AgentServer verifies the Router's invocation token and places the verified grant in `metadata.invocation` of the
// envelope on stdin (Agent/server/AgentServer.mjs, `requireVerifiedInvocation`). This script turns the grant into
// authentication info with Agent/lib/invocation-auth.mjs and refuses, before any other work, a caller that is not a
// user with the admin role and without the guest role (lib/admin.mjs).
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

async function authInfoFrom(envelope, name) {
    const invocation = envelope?.metadata?.invocation;
    if (!invocation || typeof invocation !== 'object' || invocation.tool !== name) {
        throw fail('access_denied', 'Access denied: a verified tool invocation is required.');
    }
    const modulePath = process.env.PLOINKY_INVOCATION_AUTH_MODULE || '/Agent/lib/invocation-auth.mjs';
    const { authInfoFromInvocation } = await import(modulePath);
    return authInfoFromInvocation(invocation, { invocationToken: envelope?.metadata?.invocationToken || '' });
}

function inputOf(envelope) {
    const input = envelope.input ?? envelope.arguments;
    return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

async function main() {
    const name = String(process.env.TOOL_NAME || '');
    if (!TOOL_NAME.test(name)) throw fail('bad_request', 'Unsupported Security Monitor tool.');
    const envelope = await readEnvelope();
    const authInfo = await authInfoFrom(envelope, name);
    // Before anything is read from the request or sent to the core.
    assertAdministrator(authInfo);
    const client = createIpcClient({ actor: actorForIpc(authInfo) });
    const result = await client.call(name, inputOf(envelope));
    process.stdout.write(JSON.stringify({ ok: true, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }) }));
}

main().catch((error) => {
    const failure = publicError(error);
    process.stdout.write(JSON.stringify({ ok: false, error: failure.code, message: failure.message }));
    process.exitCode = 1;
});
