import http, { validateHeaderValue } from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROUTE = '/api/marketplace/agent-updates';
const OWNER_HEADER = 'x-ploinky-on-behalf-of';
const MAX_RESPONSE_BYTES = 1024 * 1024;

export function validAgentUpdateOwner(principal) {
    if (typeof principal !== 'string' || !/^user:\S+$/u.test(principal) || Buffer.byteLength(principal) > 1024) return false;
    try { validateHeaderValue(OWNER_HEADER, principal); return true; }
    catch { return false; }
}

export async function agentUpdatesEnabled(env = process.env) {
    try {
        const { status, result } = await requestRouter({ method: 'GET', tool: 'marketplace.read', timeout: 3000 }, env);
        return status === 200 && result.enabled === true;
    } catch {
        return false;
    }
}

export async function claimAgentUpdateCallback(sessionStore, sessionId, runId, callbackId) {
    let claimed = false;
    // Record intent before POST. Reattachment cannot tell whether the Router
    // finished a dispatched update and must never apply it again.
    await sessionStore.updateSession(sessionId, session => {
        const run = session.remoteRun;
        if (run?.runId !== runId || run.agentUpdateCallbacks?.includes(callbackId)) return;
        run.agentUpdateCallbacks = [...(run.agentUpdateCallbacks || []), callbackId];
        claimed = true;
    });
    return claimed;
}

// Sign the exact request bytes with the controller's DS015 identity. The Router
// serves the workspace switch and operation admission at this endpoint.
export async function applyAgentUpdate({ repo, agent }, { env = process.env, ownerPrincipal } = {}) {
    if (!validAgentUpdateOwner(ownerPrincipal)) throw new Error('Agent update owner is invalid');
    const body = Buffer.from(JSON.stringify({ action: 'update_agent', repo, agent, preview: false }));
    const { result } = await requestRouter({ method: 'POST', tool: 'agent-updates.update', body, timeout: 450000, ownerPrincipal }, env);
    return result;
}

async function requestRouter({ method, tool, body = Buffer.alloc(0), timeout, ownerPrincipal }, env) {
    const runtimeRoot = env.PLOINKY_AGENT_LIB_DIR || '/Agent';
    const [descriptors, assertions] = await Promise.all([
        import(pathToFileURL(path.resolve(runtimeRoot, 'client/generatedRouterDescriptor.mjs')).href),
        import(pathToFileURL(path.resolve(runtimeRoot, 'lib/agentAssertion.mjs')).href),
    ]);
    const descriptor = descriptors.loadVerifiedGeneratedRouterDescriptor({ env });
    const url = descriptors.resolveGeneratedRouterOperation(descriptor, ROUTE);
    const bearer = assertions.signAgentHttpAssertion({ method, path: ROUTE, body,
        targetAgent: 'ploinky-router', tool, env });
    const { request } = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = request(url, { method, signal: AbortSignal.timeout(timeout), headers: {
            host: descriptor.requestAuthority, authorization: `Bearer ${bearer}`, accept: 'application/json',
            ...(body.length ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
            ...(ownerPrincipal ? { [OWNER_HEADER]: ownerPrincipal } : {}),
        } }, async response => {
            try {
                const chunks = [];
                let size = 0;
                for await (const chunk of response) {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) throw new Error('Agent update response is too large');
                    chunks.push(chunk);
                }
                const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid agent update response');
                resolve({ status: response.statusCode, result });
            } catch (error) { reject(error); }
        });
        req.once('error', reject);
        req.end(body.length ? body : undefined);
    });
}
