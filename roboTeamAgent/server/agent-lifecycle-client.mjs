import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const clients = new Map();

// The Ploinky client for robot-triggered restarts. It resolves to null when Ploinky does not ship it, so an older
// Ploinky simply leaves the feature off. Only the mounted Agent library is read: a workspace checkout is a place a robot
// can write, and this file runs inside RoboTeam.
export async function agentLifecycleClient(env = process.env) {
    const root = String(env?.PLOINKY_AGENT_LIB_DIR || '/Agent');
    const file = path.join(root, 'client/AgentLifecycleClient.mjs');
    if (!fs.existsSync(file)) return null;
    if (!clients.has(file)) clients.set(file, (await import(pathToFileURL(file).href)).createAgentLifecycleClient());
    return clients.get(file);
}
