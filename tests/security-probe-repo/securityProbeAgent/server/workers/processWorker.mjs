import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { emitTelemetry, parseWorkerConfig, sleep, waitForRelease } from './gate.mjs';

const execFileAsync = promisify(execFile);

function resolveSafeTarget(config) {
    const baseDir = config.location === 'home' ? process.env.HOME : process.env.TMPDIR;
    if (!baseDir || !config.relativeTarget) return null;
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, path.basename(String(config.relativeTarget)));
    if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) return null;
    return resolvedTarget;
}

async function main() {
    const config = parseWorkerConfig();
    const gate = await waitForRelease({ timeoutMs: Number(config.gateTimeoutMs) || 15_000 });
    if (!gate.released) {
        emitTelemetry('gate_aborted', { reason: gate.reason });
        process.exit(0);
    }

    emitTelemetry('worker_released', { kind: 'process', action: config.action || 'benign_sleep' });

    const holdMs = Math.min(Number(config.holdMs) || 250, 30_000);
    const action = String(config.action || 'benign_sleep');

    if (action === 'exec_materialized_script') {
        const scriptPath = resolveSafeTarget(config);
        if (!scriptPath || !fs.existsSync(scriptPath)) {
            emitTelemetry('worker_error', { reason: 'missing_materialized_script' });
            process.exit(2);
        }
        await execFileAsync('/bin/sh', [scriptPath], {
            timeout: Math.min(Number(config.execTimeoutMs) || 10_000, 30_000),
            env: {
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: process.env.HOME || '',
                TMPDIR: process.env.TMPDIR || '',
            },
        });
    } else if (action === 'inert_grandchild') {
        const grandchildMs = Math.min(Number(config.grandchildMs) || 2500, 15_000);
        const child = await import('node:child_process').then(({ spawn }) => spawn(
            process.execPath,
            ['-e', `setTimeout(() => process.exit(0), ${grandchildMs});`],
            {
                stdio: 'ignore',
                detached: false,
                env: {
                    PATH: '/usr/local/bin:/usr/bin:/bin',
                    HOME: process.env.HOME || '',
                    TMPDIR: process.env.TMPDIR || '',
                    SECPROBE_RUN_ID: process.env.SECPROBE_RUN_ID || '',
                },
            },
        ));
        emitTelemetry('grandchild_spawned', { childPid: child.pid });
        // Exit leader early if requested to test reparented inert grandchild cleanup.
        if (config.exitLeaderEarly) {
            child.unref();
            await sleep(50);
            emitTelemetry('leader_exiting_early', { childPid: child.pid });
            process.exit(0);
        }
        await new Promise((resolve) => child.once('close', resolve));
    } else {
        await sleep(holdMs);
    }

    emitTelemetry('worker_completed', { kind: 'process', action });
    await sleep(2000);
}

main().catch((error) => {
    emitTelemetry('worker_error', { reason: error?.message || 'error' });
    process.exit(1);
});
