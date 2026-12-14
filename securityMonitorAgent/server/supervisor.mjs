#!/usr/bin/env node
// Starts and restarts, with bounded backoff, the children of server/children.mjs and Ploinky's AgentServer, as
// Workspace Monitor's supervisor does. It also makes what the processes share: the owner-only runtime directory in
// which the core process listens, and the two secrets of that socket (lib/ipc.mjs). The core gets both; the scanner only
// the internal one; the AgentServer (and so the tool scripts) only the administrator one. They live as
// long as this process, so they survive a restart of the core. Neither secret is ever logged.
//
// Limit: the processes run as one user in one container, so a process that can read another's /proc/<pid>/environ can
// read its secret. The split keeps a confused or compromised scanner from reaching the administrator tools through the
// socket's own checks; it is not isolation between processes of the same user.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { IPC_ADMIN_SECRET_ENV, IPC_INTERNAL_SECRET_ENV, IPC_SECRET_ENV, IPC_SOCKET_ENV } from '../lib/ipc.mjs';
import { CHILDREN } from './children.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SERVER = Object.freeze({ command: '/bin/sh', args: ['/Agent/server/AgentServer.sh'] });

// A container-local tmpfs where there is one: the Box's shared file system has broken socket semantics on macOS, and
// the path stays short enough for a Unix socket.
export function makeRuntime({ platform = process.platform, base = null } = {}) {
    const root = base || (platform === 'linux' && fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const directory = fs.mkdtempSync(path.join(root, 'sm-'));
    fs.chmodSync(directory, 0o700);
    const adminSecret = crypto.randomBytes(32).toString('hex');
    let internalSecret = crypto.randomBytes(32).toString('hex');
    while (internalSecret === adminSecret) internalSecret = crypto.randomBytes(32).toString('hex');
    return { directory, socket: path.join(directory, 'core.sock'), adminSecret, internalSecret };
}

// The environment of one process: what the supervisor was given, without any value of the socket variables it inherited,
// plus the socket and the secrets of its side.
export function ipcEnvironment(env, runtime, side) {
    const out = { ...env };
    for (const name of [IPC_SECRET_ENV, IPC_ADMIN_SECRET_ENV, IPC_INTERNAL_SECRET_ENV]) delete out[name];
    out[IPC_SOCKET_ENV] = runtime.socket;
    if (side === 'core') {
        out[IPC_ADMIN_SECRET_ENV] = runtime.adminSecret;
        out[IPC_INTERNAL_SECRET_ENV] = runtime.internalSecret;
    } else if (side === 'admin') {
        out[IPC_SECRET_ENV] = runtime.adminSecret;
    } else {
        out[IPC_SECRET_ENV] = runtime.internalSecret;
    }
    return out;
}

export function createSupervisor({
    children = CHILDREN,
    spawnImpl = spawn,
    env = process.env,
    serverDir = SERVER_DIR,
    agentServer = AGENT_SERVER,
    runtime = null,
    log = (message) => console.error(`[security-monitor] ${message}`),
    delays = { initialMs: 1000, maxMs: 30_000, stableMs: 30_000 },
    now = () => Date.now(),
} = {}) {
    const shared = runtime || makeRuntime();
    // A child that does not say its side is an internal client: the least it can be given.
    const envFor = (side) => ipcEnvironment(env, shared, side);
    const running = new Set();
    const timers = new Set();
    let stopping = false;

    function start(command, args, side) {
        const child = spawnImpl(command, args, { stdio: 'inherit', env: envFor(side) });
        running.add(child);
        child.once('close', () => running.delete(child));
        return child;
    }

    function supervise(name, script, side) {
        let delayMs = delays.initialMs;
        const launch = () => {
            if (stopping) return;
            const startedAt = now();
            const child = start(process.execPath, [path.join(serverDir, script)], side);
            child.once('close', (code) => {
                if (stopping) return;
                // A child that ran a while before it stopped starts its backoff again.
                if (now() - startedAt >= delays.stableMs) delayMs = delays.initialMs;
                log(`${name} stopped unexpectedly (${code ?? 'signal'}); restarting in ${delayMs} ms.`);
                const timer = setTimeout(() => { timers.delete(timer); launch(); }, delayMs);
                timers.add(timer);
                timer.unref?.();
                delayMs = Math.min(delayMs * 2, delays.maxMs);
            });
        };
        launch();
    }

    function stopAll(signal = 'SIGTERM') {
        if (stopping) return;
        stopping = true;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        for (const child of running) {
            try { child.kill(signal); } catch { /* already gone */ }
        }
    }

    return {
        runtime: shared,
        envFor,
        stopAll,
        async run() {
            for (const child of children) supervise(child.name, child.script, child.ipc ?? (child.name === 'core' ? 'core' : 'internal'));
            const server = start(agentServer.command, agentServer.args, 'admin');
            const closed = new Promise((resolve) => server.once('close', (code, signal) => resolve({ code, signal })));
            const result = await closed;
            stopAll();
            return Number.isInteger(result.code) ? result.code : result.signal ? 1 : 0;
        },
        cleanup() {
            fs.rmSync(shared.directory, { recursive: true, force: true });
        },
    };
}

async function main() {
    const supervisor = createSupervisor();
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => supervisor.stopAll(signal));
    try {
        process.exitCode = await supervisor.run();
    } finally {
        supervisor.cleanup();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(`[security-monitor] supervisor failed: ${error?.message || error}`);
        process.exitCode = 1;
    });
}
