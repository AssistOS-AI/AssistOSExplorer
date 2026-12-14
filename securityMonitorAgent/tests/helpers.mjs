// Shared helpers of the tests: temporary data roots, an injected clock, router-shaped invocation grants.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const agentRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sharedInvocationAuth = path.resolve(agentRoot, '..', 'shared', 'invocation-auth.mjs');

export async function tempDir(t, prefix = 'sm-test-') {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

export function createClock(start = 1_700_000_000_000) {
    let value = start;
    return { now: () => value, advance(ms) { value += ms; }, set(next) { value = next; } };
}

// The grant the AgentServer places in `metadata.invocation` (Agent/lib/invocation-auth.mjs reads this shape).
export function grant({ tool, sub, actor, usr, caller }) {
    return { iss: 'ploinky-router', aud: 'agent:AchillesIDE/securityMonitorAgent', tool, sub, ...(actor ? { actor } : {}), ...(usr ? { usr } : {}), ...(caller ? { caller } : {}), scope: [], workspace_id: 'ws' };
}
